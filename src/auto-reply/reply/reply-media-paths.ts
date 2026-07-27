// Resolves media paths from reply payloads into runtime attachment metadata.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maxBytesForKind } from "@openclaw/media-core/constants";
import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolvePathFromInput, toRelativeWorkspacePath } from "../../agents/path-policy.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "../../agents/sandbox/constants.js";
import {
  assertMediaNotDataUrl,
  resolveAllowedManagedMediaPath,
  resolveSandboxedMediaSource,
} from "../../agents/sandbox-paths.js";
import {
  ensureSandboxWorkspaceForSession,
  resolveSandboxContext,
} from "../../agents/sandbox.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { resolveChannelAccountMediaMaxMb } from "../../media/configured-max-bytes.js";
import { resolveOutboundAttachmentFromUrl } from "../../media/outbound-attachment.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { MEDIA_MAX_BYTES } from "../../media/store.js";
import { appendReplyMediaFailureWarning, copyReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

const FILE_URL_RE = /^file:\/\//i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HAS_FILE_EXT_RE = /\.\w{1,10}$/;

function isLikelyLocalMediaSource(media: string): boolean {
  return (
    FILE_URL_RE.test(media) ||
    media.startsWith("/") ||
    media.startsWith("./") ||
    media.startsWith("../") ||
    media.startsWith("~") ||
    WINDOWS_DRIVE_RE.test(media) ||
    media.startsWith("\\\\") ||
    (!SCHEME_RE.test(media) &&
      (media.includes("/") || media.includes("\\") || HAS_FILE_EXT_RE.test(media)))
  );
}

function getPayloadMediaList(payload: ReplyPayload): string[] {
  return resolveSendableOutboundReplyParts(payload).mediaUrls;
}

function resolveReplyMediaMaxBytes(params: {
  cfg: OpenClawConfig;
  channel?: string;
  accountId?: string;
}): number {
  const limitMb =
    resolveChannelAccountMediaMaxMb(params) ?? params.cfg.agents?.defaults?.mediaMaxMb;
  return typeof limitMb === "number" && Number.isFinite(limitMb) && limitMb > 0
    ? Math.floor(limitMb * 1024 * 1024)
    : MEDIA_MAX_BYTES;
}

export function createReplyMediaPathNormalizer(params: {
  cfg: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  workspaceDir: string;
  messageProvider?: string;
  accountId?: string;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
  requesterSenderId?: string;
  requesterSenderName?: string;
  requesterSenderUsername?: string;
  requesterSenderE164?: string;
}): (payload: ReplyPayload) => Promise<ReplyPayload> {
  // Prefer an explicit agentId so callers without a resolved sessionKey (e.g.
  // `openclaw agent --deliver` with `--reply-channel/--reply-to`) still get
  // the stricter agent-scoped file-read policy applied during staging.
  const agentId =
    params.agentId ??
    (params.sessionKey
      ? resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg })
      : undefined);
  const maxBytes = resolveReplyMediaMaxBytes({
    cfg: params.cfg,
    channel: params.messageProvider,
    accountId: params.accountId,
  });
  let sandboxInfoPromise: ReturnType<typeof ensureSandboxWorkspaceForSession> | undefined;
  let sandboxContextPromise: ReturnType<typeof resolveSandboxContext> | undefined;
  const persistedMediaBySource = new Map<string, Promise<string>>();

  const resolveSandboxInfo = async () => {
    sandboxInfoPromise ??= ensureSandboxWorkspaceForSession({
      config: params.cfg,
      sessionKey: params.sessionKey,
      workspaceDir: params.workspaceDir,
    });
    return await sandboxInfoPromise;
  };

  const resolveSshSandboxContext = async () => {
    const sandboxInfo = await resolveSandboxInfo();
    if (sandboxInfo?.backendId !== "ssh") {
      return undefined;
    }
    sandboxContextPromise ??= resolveSandboxContext({
      config: params.cfg,
      sessionKey: params.sessionKey,
      workspaceDir: params.workspaceDir,
    });
    const sandboxContext = await sandboxContextPromise;
    return sandboxContext?.backendId === "ssh" && sandboxContext.fsBridge
      ? sandboxContext
      : undefined;
  };

  const resolveMediaAccessForSource = (media: string) =>
    resolveAgentScopedOutboundMediaAccess({
      cfg: params.cfg,
      agentId,
      workspaceDir: params.workspaceDir,
      mediaSources: [media],
      sessionKey: params.sessionKey,
      messageProvider: params.sessionKey ? undefined : params.messageProvider,
      accountId: params.accountId,
      requesterSenderId: params.requesterSenderId,
      requesterSenderName: params.requesterSenderName,
      requesterSenderUsername: params.requesterSenderUsername,
      requesterSenderE164: params.requesterSenderE164,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
    });

  const persistLocalReplyMedia = async (media: string): Promise<string> => {
    if (!isLikelyLocalMediaSource(media)) {
      return media;
    }
    const managedMediaPath = await resolveAllowedManagedMediaPath(media);
    if (managedMediaPath) {
      return managedMediaPath;
    }
    const cached = persistedMediaBySource.get(media);
    if (cached) {
      return await cached;
    }
    const persistPromise = resolveOutboundAttachmentFromUrl(media, maxBytes, {
      mediaAccess: resolveMediaAccessForSource(media),
    })
      .then((saved) => saved.path)
      .catch((err: unknown) => {
        persistedMediaBySource.delete(media);
        throw err;
      });
    persistedMediaBySource.set(media, persistPromise);
    return await persistPromise;
  };

  const persistSshSandboxReplyMedia = async (media: string): Promise<string | undefined> => {
    const sandboxContext = await resolveSshSandboxContext();
    const fsBridge = sandboxContext?.fsBridge;
    if (!sandboxContext || !fsBridge) {
      return undefined;
    }
    let sandboxPath = media;
    if (FILE_URL_RE.test(sandboxPath)) {
      try {
        sandboxPath = fileURLToPath(sandboxPath);
      } catch {
        return undefined;
      }
    }
    let resolvedPath: ReturnType<typeof fsBridge.resolvePath>;
    try {
      resolvedPath = fsBridge.resolvePath({
        filePath: sandboxPath,
        cwd: sandboxContext.containerWorkdir,
      });
    } catch {
      return undefined;
    }
    const stat = await fsBridge.stat({ filePath: resolvedPath.containerPath });
    if (!stat) {
      throw new Error(`Sandbox media file not found: ${media}`);
    }
    if (stat.type !== "file") {
      throw new Error(`Sandbox media path is not a file: ${media}`);
    }
    // Match web-media's fetch allowance: an image may be larger before it is
    // compressed, while the bridge still bounds bytes buffered over SSH.
    const readBudget = Math.min(
      Math.max(maxBytes, maxBytesForKind("document")),
      SANDBOX_COMMAND_MAX_BUFFER_BYTES,
    );
    if (stat.size > readBudget) {
      throw new Error(`Sandbox media file exceeds the ${readBudget}-byte read limit: ${media}`);
    }
    const remotePath = resolvedPath.containerPath;
    return (
      await resolveOutboundAttachmentFromUrl(remotePath, maxBytes, {
        // The reader below accepts only this bridge-resolved remote path. The
        // lexical root satisfies the loader contract without widening host reads.
        localRoots: [path.posix.dirname(remotePath)],
        readFile: async (filePath) => {
          if (filePath !== remotePath) {
            throw new Error(`Unexpected sandbox media path: ${filePath}`);
          }
          return await fsBridge.readFile({ filePath: remotePath, maxBytes: readBudget });
        },
      })
    ).path;
  };

  const resolveWorkspaceRelativeMedia = (media: string): string => {
    const relativeWorkspacePath = toRelativeWorkspacePath(params.workspaceDir, media, {
      cwd: params.workspaceDir,
    });
    return resolvePathFromInput(relativeWorkspacePath, params.workspaceDir);
  };

  const resolveAbsoluteWorkspaceMedia = (media: string): string | undefined => {
    if (FILE_URL_RE.test(media) || (!path.isAbsolute(media) && !WINDOWS_DRIVE_RE.test(media))) {
      return undefined;
    }
    try {
      return resolveWorkspaceRelativeMedia(media);
    } catch {
      return undefined;
    }
  };

  const normalizeMediaSource = async (raw: string): Promise<string> => {
    const media = raw.trim();
    if (!media) {
      return media;
    }
    assertMediaNotDataUrl(media);
    if (isPassThroughRemoteMediaSource(media)) {
      return media;
    }
    const likelyLocalMedia = isLikelyLocalMediaSource(media);
    const absoluteWorkspaceMedia = resolveAbsoluteWorkspaceMedia(media);
    if (absoluteWorkspaceMedia) {
      return await persistLocalReplyMedia(absoluteWorkspaceMedia);
    }
    const sandboxInfo = likelyLocalMedia ? await resolveSandboxInfo() : undefined;
    if (sandboxInfo?.backendId === "ssh") {
      const remoteSandboxMedia = await persistSshSandboxReplyMedia(media);
      if (remoteSandboxMedia) {
        return remoteSandboxMedia;
      }
    }
    const isRelativeLocalMedia =
      likelyLocalMedia &&
      !FILE_URL_RE.test(media) &&
      !media.startsWith("~") &&
      !path.isAbsolute(media) &&
      !WINDOWS_DRIVE_RE.test(media);
    if (sandboxInfo?.workspaceDir) {
      let sandboxResolvedMedia: string;
      try {
        sandboxResolvedMedia = await resolveSandboxedMediaSource({
          media,
          sandboxRoot: sandboxInfo.workspaceDir,
        });
      } catch (err) {
        if (FILE_URL_RE.test(media)) {
          throw new Error(
            "Host-local MEDIA file URLs are blocked in normal replies. Use a safe path or the message tool.",
            { cause: err },
          );
        }
        throw err;
      }
      return await persistLocalReplyMedia(sandboxResolvedMedia);
    }
    if (isRelativeLocalMedia) {
      return await persistLocalReplyMedia(resolveWorkspaceRelativeMedia(media));
    }
    if (!likelyLocalMedia) {
      return media;
    }
    if (FILE_URL_RE.test(media)) {
      throw new Error(
        "Host-local MEDIA file URLs are blocked in normal replies. Use a safe path or the message tool.",
      );
    }
    return await persistLocalReplyMedia(media);
  };

  return async (payload) => {
    const mediaList = getPayloadMediaList(payload);
    if (mediaList.length === 0) {
      return payload;
    }

    const normalizedMedia: string[] = [];
    const seen = new Set<string>();
    let firstMediaDropError: unknown;
    for (const media of mediaList) {
      let normalized: string;
      try {
        normalized = await normalizeMediaSource(media);
      } catch (err) {
        firstMediaDropError ??= err;
        logVerbose(`dropping blocked reply media ${media}: ${String(err)}`);
        continue;
      }
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      normalizedMedia.push(normalized);
    }

    const text =
      firstMediaDropError === undefined
        ? payload.text
        : appendReplyMediaFailureWarning(payload.text);

    if (normalizedMedia.length === 0) {
      return copyReplyPayloadMetadata(payload, {
        ...payload,
        text,
        mediaUrl: undefined,
        mediaUrls: undefined,
      });
    }

    return copyReplyPayloadMetadata(payload, {
      ...payload,
      text,
      mediaUrl: normalizedMedia[0],
      mediaUrls: normalizedMedia,
    });
  };
}

export type ReplyMediaContext = {
  normalizePayload: (payload: ReplyPayload) => Promise<ReplyPayload>;
};

export function createReplyMediaContext(
  params: Parameters<typeof createReplyMediaPathNormalizer>[0],
): ReplyMediaContext {
  return {
    normalizePayload: createReplyMediaPathNormalizer(params),
  };
}
