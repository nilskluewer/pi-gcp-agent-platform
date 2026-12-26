// Authentication shared by the non-chat providers and opt-in web search. Never fall back to gcloud,
// an API key or another project's identity. Let GoogleAuth refresh by token expiry.
import { GoogleAuth } from "google-auth-library";
import { vertexHost, type Access } from "./catalog.ts";

type Credentials = () => Record<string, unknown>;

export type VertexAccess = Extract<Access, { kind: "vertex" }>;

export function vertexAccess(project: string, location: string, credentials: Credentials): VertexAccess {
  let auth: GoogleAuth | undefined;
  let previous: string | undefined;
  return {
    kind: "vertex", project, location,
    async headers() {
      // ADC login and key rotation can replace credentials without changing the path.
      // Give GoogleAuth the validated snapshot, not a filename it reads again later.
      const snapshot = credentials();
      const serialized = JSON.stringify(snapshot);
      if (!auth || previous !== serialized) {
        auth = new GoogleAuth({ credentials: snapshot, scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
        previous = serialized;
      }
      let token: string | null | undefined;
      try { token = await auth.getAccessToken(); } catch {
        throw new Error("Google Cloud authentication failed. Check the selected credentials in /gcp-setup.");
      }
      if (!token) throw new Error("No Google Cloud access token. Check /gcp-setup.");
      return { Authorization: `Bearer ${token}`, "X-Goog-User-Project": project };
    },
  };
}

/** Expose only authenticated catalog, validation and generation requests for this target. */
export function searchConnection(project: string, location: string, authMode: string,
  credentials: Credentials, isCurrent: () => boolean) {
  const access = vertexAccess(project, location, credentials);
  return {
    project, location, authMode,
    async request(input: string, init: RequestInit) {
      const url = new URL(input);
      const prefix = `/v1/projects/${project}/locations/${location}/publishers/google/models/`;
      const catalog = url.pathname === "/v1beta1/publishers/google/models" && (init.method ?? "GET") === "GET";
      const model = init.method === "POST" && url.pathname.startsWith(prefix) &&
        /^gemini-[a-z0-9.-]+:(countTokens|generateContent)$/.test(url.pathname.slice(prefix.length));
      if (url.origin !== vertexHost(location) || url.username || url.password || (!catalog && !model)) {
        throw new Error("Search request does not match the configured Google Cloud endpoint.");
      }
      const check = () => {
        init.signal?.throwIfAborted();
        if (!isCurrent()) throw new Error("Google Cloud settings changed. Review /search-setup before retrying.");
      };
      check();
      const headers = new Headers(init.headers);
      for (const [key, value] of Object.entries(await access.headers())) headers.set(key, value);
      check();
      return fetch(url, { method: init.method, body: init.body, signal: init.signal, headers, redirect: "error" });
    },
  };
}
