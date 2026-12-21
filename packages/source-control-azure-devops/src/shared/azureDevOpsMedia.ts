import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

// `{organization}/{project}` on dev.azure.com, `{project}` (or `DefaultCollection/{project}`) on a
// legacy `{organization}.visualstudio.com` host. Azure DevOps Server keeps its own sign-in.
const PULL_REQUEST_ATTACHMENT_PATH =
  /^\/(?:[^/]+\/){1,2}_apis\/git\/repositories\/[^/]+\/pullrequests\/\d+\/attachments\/([^/]+)$/iu;
const WORK_ITEM_ATTACHMENT_PATH = /^\/(?:[^/]+\/){1,2}_apis\/wit\/attachments\/[0-9a-f-]{36}$/iu;

/** Hosts whose media `az`'s Microsoft Entra sign-in is accepted on. */
export function isAzureDevOpsMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "dev.azure.com" || host.endsWith(".visualstudio.com");
}

function safeFileName(raw: string | null | undefined): string {
  let decoded = raw ?? "";
  try {
    decoded = decodeURIComponent(decoded);
  } catch {}
  const name = decoded.replace(/[\p{Cc}\\/]/gu, "");
  return name.length > 0 ? name : "azure-devops-media";
}

/** Pull request and work item attachments, which Azure DevOps only serves to a signed-in request. */
export function azureDevOpsMediaUrl(url: URL): SourceControlMediaUrl | null {
  if (url.protocol !== "https:" || url.port !== "" || !isAzureDevOpsMediaHost(url.hostname)) {
    return null;
  }
  const origin = `https://${url.hostname.toLowerCase()}`;
  const pullRequestAttachment = PULL_REQUEST_ATTACHMENT_PATH.exec(url.pathname);
  if (pullRequestAttachment !== null) {
    return {
      fetchUrl: `${origin}${url.pathname}`,
      fileName: safeFileName(pullRequestAttachment[1]),
    };
  }
  if (WORK_ITEM_ATTACHMENT_PATH.test(url.pathname)) {
    const fileName = url.searchParams.get("fileName");
    return {
      fetchUrl: `${origin}${url.pathname}${fileName === null ? "" : `?fileName=${encodeURIComponent(fileName)}`}`,
      fileName: safeFileName(fileName),
      // A work item attachment is addressed by its own ID and never changes.
      immutable: true,
    };
  }
  return null;
}
