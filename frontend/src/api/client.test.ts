import { it, expect, vi } from "vitest";
import { api, setCsrf, request, validBase, downloadReport } from "./client";
it("uses same-origin cookies and a CSRF header without internal secrets", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ scenario: { id: "x" } }), { status: 201 }),
    );
  vi.stubGlobal("fetch", fetcher);
  setCsrf("anti-csrf-test");
  await request("/simulation/scenarios", { method: "POST", body: "{}" });
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    credentials: "same-origin",
    headers: { "x-csrf-token": "anti-csrf-test" },
  });
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain(
    "simulation-control-token",
  );
});
it("surfaces backend errors and status", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: "Run is active" }), {
          status: 409,
        }),
      ),
  );
  await expect(api.verify("test")).rejects.toMatchObject({
    message: "Run is active",
    status: 409,
  });
});
it("forwards cancellation to a read request", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response('{"items":[]}'));
  vi.stubGlobal("fetch", fetcher);
  const c = new AbortController();
  await api.scenarios(20, c.signal);
  expect(fetcher.mock.calls[0][0]).toContain("offset=20");
  expect(fetcher.mock.calls[0][1].signal).toBe(c.signal);
});
it("refuses cross-origin browser API configuration", () =>
  expect(() => validBase("https://untrusted.example")).toThrow("same-origin"));
it("rejects non-JSON success responses instead of treating a proxy page as API data", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response("<html>Not the API</html>")),
  );
  await expect(api.session()).rejects.toThrow("did not return JSON");
});
it("expires the operator session when a report download is unauthorized", async () => {
  const listener = vi.fn();
  window.addEventListener("seatlab:unauthorized", listener);
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(new Response('{"error":"Sign in"}', { status: 401 })),
  );
  await expect(downloadReport("id", "pdf")).rejects.toMatchObject({
    status: 401,
  });
  expect(listener).toHaveBeenCalledOnce();
  window.removeEventListener("seatlab:unauthorized", listener);
});
