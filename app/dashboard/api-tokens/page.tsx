"use client";

import { useEffect, useState } from "react";
import { Check, Copy, KeyRound, Plus, Trash2, X } from "lucide-react";

interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface CreatedToken extends ApiToken {
  token: string;
}

function formatDate(value: string | null): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ApiTokensPage() {
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
    loadTokens();
  }, []);

  const loadTokens = async () => {
    try {
      const res = await fetch("/api/tokens");
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setLoadError(err.error ?? "Failed to load tokens");
        return;
      }
      setTokens(await res.json());
      setLoadError(null);
    } catch {
      setLoadError("Failed to load tokens");
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCreateError(data.error ?? "Failed to create token");
        return;
      }
      const createdToken = data as CreatedToken;
      setCreated(createdToken);
      setTokens((prev) => [
        {
          id: createdToken.id,
          name: createdToken.name,
          prefix: createdToken.prefix,
          createdAt: createdToken.createdAt,
          lastUsedAt: createdToken.lastUsedAt,
        },
        ...prev,
      ]);
      setName("");
    } catch {
      setCreateError("Failed to create token");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string): Promise<boolean> => {
    const res = await fetch(`/api/tokens/${id}`, { method: "DELETE" });
    if (res.ok || res.status === 404) {
      setTokens((prev) => prev.filter((t) => t.id !== id));
      if (created?.id === id) setCreated(null);
      return true;
    }
    return false;
  };

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-8 sm:py-10">
      <div className="mb-6 sm:mb-8">
        <h1 className="text-h1">API tokens</h1>
        <p className="text-text-secondary mt-1 text-[13px] sm:text-[14px]">
          Personal tokens let scripts and AI agents read and update your
          applications over HTTP. A token has the same access to your data as
          you do, except creating tokens and running the scraper. Keep it
          secret.
        </p>
      </div>

      {/* Create */}
      <form onSubmit={handleCreate} className="card p-4 sm:p-5 mb-4">
        <label
          htmlFor="token-name"
          className="block text-[13px] font-medium text-text-secondary mb-2"
        >
          New token name
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            id="token-name"
            type="text"
            className="input"
            placeholder="e.g. Claude scheduled task"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            type="submit"
            className="btn-primary shrink-0"
            disabled={!name.trim() || creating}
          >
            <Plus size={16} />
            {creating ? "Creating…" : "Create token"}
          </button>
        </div>
        {createError && (
          <p className="mt-2 text-[13px] text-clay-500">{createError}</p>
        )}
      </form>

      {created && (
        <NewTokenNotice
          token={created.token}
          name={created.name}
          origin={origin}
          onClose={() => setCreated(null)}
        />
      )}

      {/* List */}
      {loading ? (
        <div className="card text-center py-12 text-[13px] text-text-muted">
          Loading…
        </div>
      ) : loadError ? (
        <div className="card text-center py-12 text-[13px] text-clay-500">
          {loadError}
        </div>
      ) : tokens.length === 0 ? (
        <div className="card text-center py-12 px-4">
          <KeyRound size={24} className="mx-auto text-text-muted mb-3" />
          <p className="text-[14px] text-text-secondary">No active tokens</p>
        </div>
      ) : (
        <div className="space-y-2">
          {tokens.map((t) => (
            <TokenRow key={t.id} token={t} onRevoke={() => handleRevoke(t.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

function NewTokenNotice({
  token,
  name,
  origin,
  onClose,
}: {
  token: string;
  name: string;
  origin: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be blocked; the token is selectable as a fallback.
    }
  };

  return (
    <div className="card border-teal-200 bg-teal-50 p-4 sm:p-5 mb-4">
      <div className="flex items-start justify-between gap-3 mb-2">
        <p className="text-[14px] font-medium text-text-primary">
          Token “{name}” created. Copy it now — you won’t see it again.
        </p>
        <button
          onClick={onClose}
          className="btn-ghost h-8 w-8 p-0 shrink-0"
          aria-label="Dismiss"
        >
          <X size={16} />
        </button>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <code className="input font-mono text-[13px] break-all select-all bg-surface">
          {token}
        </code>
        <button onClick={copy} className="btn-secondary shrink-0">
          {copied ? <Check size={16} /> : <Copy size={16} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p className="mt-3 text-[12px] text-text-secondary">
        Try it:{" "}
        <code className="font-mono break-all">
          curl -H &quot;Authorization: Bearer $JOB_TRACKER_TOKEN&quot;{" "}
          {origin || ""}/api/applications?view=compact
        </code>
      </p>
    </div>
  );
}

function TokenRow({
  token,
  onRevoke,
}: {
  token: ApiToken;
  onRevoke: () => Promise<boolean>;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const revoke = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await onRevoke();
    if (!ok) {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <div className="card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="text-[14px] sm:text-[15px] font-medium text-text-primary truncate">
            {token.name}
          </p>
          <span className="pill bg-muted text-text-secondary font-mono">
            {token.prefix}…
          </span>
        </div>
        <p className="mt-1 text-[12px] text-text-muted">
          Created {formatDate(token.createdAt)} · Last used{" "}
          {formatDate(token.lastUsedAt)}
        </p>
      </div>

      {confirm ? (
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={revoke}
            className="btn-danger h-9"
            disabled={busy}
          >
            {busy ? "Revoking…" : "Revoke"}
          </button>
          <button
            onClick={() => setConfirm(false)}
            className="btn-ghost h-9"
            disabled={busy}
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          onClick={() => setConfirm(true)}
          className="btn-ghost h-9 shrink-0 self-start sm:self-auto"
          title="Revoke token"
        >
          <Trash2 size={16} />
          Revoke
        </button>
      )}
    </div>
  );
}
