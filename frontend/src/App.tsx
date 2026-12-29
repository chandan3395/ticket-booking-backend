import { Comparison, SavedReport } from "./pages/Comparison";
import { useEffect, useState } from "react";
import {
  HashRouter,
  NavLink,
  Route,
  Routes,
  Link,
  useLocation,
} from "react-router-dom";
import {
  Activity,
  LayoutDashboard,
  SlidersHorizontal,
  Radio,
  History as HistoryIcon,
  ChartNoAxesCombined,
  Settings as SettingsIcon,
  Sun,
  Moon,
  LogOut,
  ShieldCheck,
} from "lucide-react";
import { api, ApiError, configureBase, getBase, setCsrf } from "./api/client";
import { Dashboard } from "./pages/Dashboard";
import { ScenarioBuilder } from "./pages/ScenarioBuilder";
import { History } from "./pages/History";
import { Live } from "./pages/Live";
import { Results } from "./pages/Results";
import { Settings } from "./pages/Settings";
import { ErrorState, Loading } from "./components/ui";
function Login({
  done,
  initialError,
}: {
  done: () => void;
  initialError: string;
}) {
  const [password, setPassword] = useState(""),
    [error, setError] = useState(initialError),
    [busy, setBusy] = useState(false),
    [base, setBase] = useState(getBase());
  async function submit(e: React.SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      configureBase(base);
      const s = await api.login(password);
      setPassword("");
      setCsrf(s.csrfToken || "");
      done();
    } catch (e) {
      setPassword("");
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="login-screen">
      <div className="login-story">
        <div className="brand">
          <Activity />
          SeatLab<span>ENGINEERING CONSOLE</span>
        </div>
        <div>
          <p className="eyebrow">BACKEND BEHAVIOR, MADE VISIBLE</p>
          <h1>
            Observe the race.
            <br />
            Verify the outcome.
          </h1>
          <p>
            A workspace for real HTTP workloads, concurrent seat contention and
            database-backed correctness.
          </p>
          <div className="login-principles">
            <span>01 Configure an experiment</span>
            <span>02 Observe committed events</span>
            <span>03 Investigate the evidence</span>
          </div>
        </div>
        <small>Local simulation platform · no external payment gateway</small>
      </div>
      <div className="login-form">
        <ShieldCheck size={30} />
        <h3>Please Enter the Simulator password as : e6cb7a1669dc6a97233afccea686296849b5c59d134757a9d3b59fec1d6c5a49</h3>
        <h2>Open your workspace</h2>
        <p>
          Sign in with the operator password configured on your local backend.
        </p>
        <form onSubmit={submit}>
          <label className="field">
            Operator password
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <details>
            <summary>Connection settings</summary>
            <label className="field">
              Backend API base URL
              <input value={base} onChange={(e) => setBase(e.target.value)} />
            </label>
          </details>
          {error && <ErrorState error={error} />}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Connecting…" : "Sign in to SeatLab"}
          </button>
        </form>
        <small>
          Internal tokens and provider secrets never enter the browser. Sessions
          remain local to this backend.
        </small>
      </div>
    </div>
  );
}
const navigation = [
  ["/", "Dashboard", LayoutDashboard],
  ["/scenarios", "Scenario builder", SlidersHorizontal],
  ["/live", "Live execution", Radio],
  ["/history", "Run history", HistoryIcon],
  ["/results", "Results & analysis", ChartNoAxesCombined],
  ["/settings", "Environment", SettingsIcon],
] as const;
function Shell({ logout }: { logout: () => void }) {
  const location = useLocation(),
    [theme, setTheme] = useState(
      localStorage.getItem("seatlab.theme") || "light",
    ),
    [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("seatlab.theme", theme);
  }, [theme]);
  useEffect(() => {
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const o = await api.overview(c.signal);
        if (!c.signal.aborted) setActive(o.totals.active);
      } catch {
        if (!c.signal.aborted) setActive(null);
      } finally {
        if (!c.signal.aborted) timer = setTimeout(refresh, 5000);
      }
    };
    void refresh();
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [location.pathname]);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Link to="/" className="brand">
          <div className="brand-icon">
            <Activity size={22} />
          </div>
          <div>
            SeatLab<small>SIMULATION CONSOLE</small>
          </div>
        </Link>
        <div className="workspace-label">WORKSPACE</div>
        <nav>
          {navigation.map(([path, label, Icon]) => (
            <NavLink key={path} to={path} end={path === "/"}>
              <Icon size={18} />
              <span>{label}</span>
              {path === "/live" && active !== null && active > 0 && (
                <i className="nav-count">{active}</i>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div>
            <span className="connection-dot online" />
            <strong>Simulation environment</strong>
          </div>
          <p>Isolated data. Real backend behavior.</p>
          <button onClick={logout}>
            <LogOut size={15} />
            Sign out
          </button>
        </div>
      </aside>
      <div className="main-column">
        <header className="topbar">
          <span>
            Workspace <span className="muted">/</span>{" "}
            {navigation.find(
              ([p]) => p !== "/" && location.pathname.startsWith(p),
            )?.[1] || "Dashboard"}
          </span>
          <div>
            <button
              className="icon-button mobile-logout"
              onClick={logout}
              aria-label="End operator session"
            >
              <LogOut size={16} />
            </button>
            <span className="environment-pill">LOCAL SIMULATION</span>
            <button
              className="icon-button"
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
              aria-label="Toggle color theme"
            >
              {theme === "light" ? <Moon size={17} /> : <Sun size={17} />}
            </button>
          </div>
        </header>
        <main>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/scenarios" element={<ScenarioBuilder />} />
            <Route path="/live" element={<History mode="live" />} />
            <Route path="/live/:id" element={<Live />} />
            <Route path="/compare" element={<Comparison />} />
            <Route path="/reports/:id" element={<SavedReport />} />
            <Route path="/history" element={<History />} />
            <Route path="/results" element={<History mode="results" />} />
            <Route path="/results/:id" element={<Results />} />
            <Route path="/settings" element={<Settings />} />
            <Route
              path="*"
              element={
                <div className="empty">
                  <h1>Page not found</h1>
                  <Link to="/">Back to dashboard</Link>
                </div>
              }
            />
          </Routes>
        </main>
        <footer className="app-footer">
          SeatLab / backend simulation platform
          <span>
            Metrics are observations. Verification establishes consistency.
          </span>
        </footer>
      </div>
    </div>
  );
}
export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    const expired = () => {
      setCsrf("");
      setError("Your operator session expired. Sign in again.");
      setAuthenticated(false);
    };
    window.addEventListener("seatlab:unauthorized", expired);
    return () => window.removeEventListener("seatlab:unauthorized", expired);
  }, []);
  useEffect(() => {
    let disposed = false;
    api
      .session()
      .then((s) => {
        if (!disposed) {
          setCsrf(s.csrfToken || "");
          setAuthenticated(s.authenticated);
        }
      })
      .catch((e) => {
        if (!disposed) {
          setError(e.message);
          setAuthenticated(false);
        }
      });
    return () => {
      disposed = true;
    };
  }, []);
  async function logout() {
    try {
      await api.logout();
      setCsrf("");
      setAuthenticated(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setCsrf("");
        setAuthenticated(false);
      } else window.alert((e as Error).message);
    }
  }
  if (authenticated === null) return <Loading />;
  return (
    <HashRouter>
      {authenticated ? (
        <Shell logout={logout} />
      ) : (
        <Login done={() => setAuthenticated(true)} initialError={error} />
      )}
    </HashRouter>
  );
}
