import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import { isAzureDevOpsMediaHost } from "../shared/azureDevOpsMedia.ts";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";

/** The Microsoft Entra application ID of Azure DevOps, which `az` issues its tokens for. */
const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
// Refresh well before expiry so a token never lapses mid-download.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

const decodeAccessToken = decodeJsonResult(
  Schema.Struct({ token: Schema.String, expiresOn: Schema.Number }),
);

const credentialedUrl = (url: URL) =>
  url.protocol === "https:" &&
  url.port === "" &&
  !url.username &&
  !url.password &&
  isAzureDevOpsMediaHost(url.hostname);

export const make = Effect.gen(function* () {
  const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
  const home = yield* HostProcess.HomeDirectory;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  let cached: { readonly token: string; readonly expiresAtMs: number } | null = null;

  // Read through `az`, so media loads with whichever account `az login` holds, as PRs do.
  const accessToken = Effect.fnUntraced(function* (refresh: boolean) {
    const now = yield* Clock.currentTimeMillis;
    if (!refresh && cached !== null && now < cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }
    cached = null;
    const output = yield* cli
      .execute({
        cwd: home,
        args: [
          "account",
          "get-access-token",
          "--resource",
          AZURE_DEVOPS_RESOURCE,
          "--query",
          "{token:accessToken,expiresOn:expires_on}",
          "--only-show-errors",
          "--output",
          "json",
        ],
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (output === null) return null;
    const decoded = decodeAccessToken(output.stdout);
    if (!Result.isSuccess(decoded)) return null;
    cached = { token: decoded.success.token, expiresAtMs: decoded.success.expiresOn * 1000 };
    return cached.token;
  });

  const fetchFollowingRedirects = Effect.fnUntraced(function* (
    request: SourceControlMediaRequest,
    token: string | null,
  ) {
    let target = URL.parse(request.url);
    for (let hop = 0; target !== null && target.protocol === "https:"; hop += 1) {
      // The token only goes to Azure DevOps itself, never to the blob store a redirect names.
      const bearer = token !== null && credentialedUrl(target) ? token : null;
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target.toString()).pipe(
            HttpClientRequest.setHeaders({
              ...request.headers,
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
            }),
            bearer === null ? (built) => built : HttpClientRequest.bearerToken(bearer),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      const location = response.headers.location;
      if (!location || hop >= MAX_REDIRECTS) return null;
      target = URL.parse(location, target.href);
    }
    return null;
  });

  return Effect.fn("AzureDevOpsMediaFetch.fetchMedia")(function* (
    request: SourceControlMediaRequest,
  ) {
    const token = yield* accessToken(false);
    const response = yield* fetchFollowingRedirects(request, token);
    // A token revoked before it expired is sent to the sign-in page, like no token at all.
    const refused =
      response === null ||
      response.status === 401 ||
      (response.headers["content-type"] ?? "").startsWith("text/html");
    if (token === null || !refused) return response;
    const fresh = yield* accessToken(true);
    return fresh === null ? response : yield* fetchFollowingRedirects(request, fresh);
  });
});
