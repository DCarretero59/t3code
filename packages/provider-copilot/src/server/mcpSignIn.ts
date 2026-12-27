import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { copilotCall, type CopilotSessionHandle } from "./sdk.ts";

interface SignIn {
  readonly pinUntil: number;
  readonly callback?: { readonly redirectUri: string; readonly state: string };
}

const SIGN_IN_PIN_MS = 10 * 60_000;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Copilot runs the sign-in and takes the browser's answer on a local port of its own machine. */
export function makeMcpSignIn(
  sessionFor: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<CopilotSessionHandle, ProviderAdapter.ProviderAdapterProtocolError>,
): ProviderAdapter.ProviderAdapterMcpSignIn & {
  readonly clear: (session: CopilotSessionHandle, server: string) => void;
  readonly isPending: (session: CopilotSessionHandle, now: number) => boolean;
} {
  const sessions = new WeakMap<CopilotSessionHandle, Map<string, SignIn>>();
  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  return {
    clear: (session, server) => {
      sessions.get(session)?.delete(server);
    },
    isPending: (session, now) => {
      const pending = sessions.get(session);
      return pending !== undefined && [...pending.values()].some(({ pinUntil }) => pinUntil > now);
    },
    start: Effect.fn("CopilotMcpSignIn.start")(function* ({ providerThread, server }) {
      const session = yield* sessionFor(providerThread);
      const pending = sessions.get(session) ?? new Map<string, SignIn>();
      sessions.set(session, pending);
      // Copilot owns the callback listener, but the user can also abandon the browser flow.
      const attempt = { pinUntil: (yield* Clock.currentTimeMillis) + SIGN_IN_PIN_MS };
      pending.set(server, attempt);
      const clear = () => {
        if (pending.get(server) === attempt) pending.delete(server);
      };
      const refused = () => {
        clear();
        return fail(server, `GitHub Copilot couldn't start the sign-in to ${server}.`);
      };
      const authorizationUrl = yield* copilotCall("mcp.oauth.login", () =>
        session.signInToMcp(server),
      ).pipe(
        Effect.mapError(refused),
        Effect.onInterrupt(() => Effect.sync(clear)),
      );
      if (authorizationUrl === undefined) {
        clear();
        return { authorizationUrl: null };
      }
      const { searchParams } = yield* Effect.try({
        try: () => new URL(authorizationUrl),
        catch: refused,
      });
      const redirectUri = searchParams.get("redirect_uri");
      const state = searchParams.get("state");
      if (redirectUri !== null && state !== null && pending.get(server) === attempt) {
        pending.set(server, { ...attempt, callback: { redirectUri, state } });
      }
      return { authorizationUrl };
    }),
    complete: Effect.fn("CopilotMcpSignIn.complete")(function* ({
      providerThread,
      server,
      callbackUrl,
    }) {
      const session = yield* sessionFor(providerThread);
      const connected = copilotCall("mcp.list", () => session.mcpConnected(server)).pipe(
        Effect.orElseSucceed(() => false),
      );
      // A browser on this machine may already have reached Copilot's own page.
      const pending = sessions.get(session);
      const signIn = pending?.get(server);
      if (yield* connected) {
        if (pending?.get(server) === signIn) pending?.delete(server);
        return;
      }
      const target = signIn?.callback;
      if (target === undefined) return yield* fail(server, `Start the sign-in to ${server} again.`);
      const callback = yield* Effect.try({
        try: () => oauthCallbackUrl(callbackUrl, target.redirectUri, target.state),
        catch: () =>
          fail(
            server,
            "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
          ),
      });
      if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
        return yield* fail(
          server,
          `GitHub Copilot takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
        );
      }
      yield* HttpClient.get(callback).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout("10 seconds"),
        Effect.ignore,
      );
      const signedIn = yield* connected.pipe(
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("500 millis") }),
        Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed(false) }),
      );
      if (pending?.get(server) === signIn) pending?.delete(server);
      if (!signedIn) {
        return yield* fail(server, `${server} didn't accept the sign-in. Start again.`);
      }
    }),
  };
}
