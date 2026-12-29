import type {
  Capabilities,
  Config,
  OffsetPage,
  Overview,
  Page,
  Progress,
  Report,
  RequestTrace,
  Run,
  Scenario,
  Seat,
  Session,
  VirtualUser,
} from "./contracts";
import type { Comparison, ExportReport, RunSelection } from "./contracts";
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export function validBase(value: string) {
  const url = new URL(value, window.location.origin);
  if (
    url.origin !== window.location.origin ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error(
      "Use a same-origin API URL. Configure the server-side Vite proxy for a different backend port.",
    );
  return url.pathname.replace(/\/$/, "");
}
let base = "/api",
  configurationError = "";
try {
  base = validBase(
    localStorage.getItem("seatlab.apiBase") ||
      import.meta.env.VITE_API_BASE_URL ||
      "/api",
  );
} catch (e) {
  configurationError = (e as Error).message;
}
let csrf = "";
export const setCsrf = (value: string) => {
  csrf = value;
};
export const getBase = () => base;
export const configureBase = (value: string) => {
  base = validBase(value);
  localStorage.setItem("seatlab.apiBase", base);
  configurationError = "";
  csrf = "";
};
export const endpoint = (path: string) => base + path;
export async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  if (configurationError) throw new ApiError(configurationError, 400);
  const response = await fetch(endpoint(path), {
    ...options,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(csrf ? { "x-csrf-token": csrf } : {}),
      ...options.headers,
    },
  });
  const body = await response.json().catch(() => {
    throw new ApiError(
      "Backend did not return JSON. Check the API base URL.",
      response.status,
    );
  });
  if (!response.ok) {
    if (response.status === 401 && path !== "/simulation/session")
      window.dispatchEvent(new Event("seatlab:unauthorized"));
    throw new ApiError(
      body.error || `HTTP ${response.status}`,
      response.status,
    );
  }
  return body as T;
}
const post = <T>(path: string, body: unknown = {}) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body) });
export const api = {
  session: () => request<Session>("/simulation/session"),
  login: (password: string) =>
    post<Session>("/simulation/session", { password }),
  logout: () => request<Session>("/simulation/session", { method: "DELETE" }),
  capabilities: (signal?: AbortSignal) =>
    request<Capabilities>("/simulation/capabilities", { signal }),
  health: (signal?: AbortSignal) =>
    request<{ status: string }>("/health", { signal }),
  overview: (signal?: AbortSignal) =>
    request<Overview>("/simulation/overview", { signal }),
  scenarios: (offset = 0, signal?: AbortSignal) =>
    request<OffsetPage<Scenario>>(
      `/simulation/scenarios?limit=20&offset=${offset}`,
      { signal },
    ),
  scenario: (id: string, signal?: AbortSignal) =>
    request<{ scenario: Scenario }>(`/simulation/scenarios/${id}`, { signal }),
  save: (body: {
    name: string;
    description: string;
    category: string;
    config: Config;
  }) => post<{ scenario: Scenario }>("/simulation/scenarios", body),
  runs: (offset = 0, signal?: AbortSignal, filters = "") =>
    request<OffsetPage<Run>>(
      `/simulation/runs?limit=20&offset=${offset}${filters}`,
      { signal },
    ),
  run: (id: string, signal?: AbortSignal) =>
    request<{ run: Run }>(`/simulation/runs/${id}`, { signal }),
  createRun: (scenario_id: string) =>
    post<{ run: Run }>("/simulation/runs", { scenario_id }),
  start: (id: string) => post<{ run: Run }>(`/simulation/runs/${id}/start`),
  stop: (id: string) => post<{ run: Run }>(`/simulation/runs/${id}/stop`),
  progress: (id: string, signal?: AbortSignal) =>
    request<{ progress: Progress }>(`/simulation/runs/${id}/progress`, {
      signal,
    }),
  seats: (id: string, after = 0, signal?: AbortSignal) =>
    request<Page<Seat>>(
      `/simulation/runs/${id}/entities/seats?limit=500&after=${after}`,
      { signal },
    ),
  users: (id: string, after = 0, signal?: AbortSignal) =>
    request<Page<VirtualUser>>(
      `/simulation/runs/${id}/users?limit=50&after=${after}`,
      { signal },
    ),
  traces: (id: string, user: string, after = 0, signal?: AbortSignal) =>
    request<Page<RequestTrace>>(
      `/simulation/runs/${id}/requests?limit=50&after=${after}&user_id=${encodeURIComponent(user)}`,
      { signal },
    ),
  reports: (id: string, offset = 0, signal?: AbortSignal) =>
    request<{ items: Report[] }>(
      `/simulation/runs/${id}/verifications?limit=20&offset=${offset}`,
      { signal },
    ),
  report: (id: string, reportId: string, signal?: AbortSignal) =>
    request<{ report: Report }>(
      `/simulation/runs/${id}/verifications/${reportId}`,
      { signal },
    ),
  verify: (id: string) =>
    post<{ report: Report }>(`/simulation/runs/${id}/verifications`),
  compare: (selections: RunSelection[], signal?: AbortSignal) =>
    request<{ comparison: Comparison }>("/simulation/comparisons", {
      method: "POST",
      body: JSON.stringify({ selections }),
      signal,
    }),
  generateReport: (selections: RunSelection[]) =>
    post<{ report: ExportReport }>("/simulation/reports", { selections }),
  exportReport: (id: string, signal?: AbortSignal) =>
    request<{ report: ExportReport }>(`/simulation/reports/${id}`, { signal }),
  exportList: (id: string, signal?: AbortSignal) =>
    request<{ items: { id: string; created_at: string }[] }>(
      `/simulation/runs/${id}/reports`,
      { signal },
    ),
};
export async function downloadReport(
  id: string,
  format: "json" | "html" | "pdf",
) {
  const response = await fetch(
    endpoint(`/simulation/reports/${id}/download?format=${format}`),
    { credentials: "same-origin" },
  );
  if (!response.ok) {
    if (response.status === 401)
      window.dispatchEvent(new Event("seatlab:unauthorized"));
    const body = await response.json().catch(() => ({}));
    throw new ApiError(body.error || "Report download failed", response.status);
  }
  const url = URL.createObjectURL(await response.blob()),
    a = document.createElement("a");
  a.href = url;
  a.download = `seatlab-${id}.${format}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
