import React, { useCallback, useEffect, useState } from "react";
import { Database, RefreshCw, Shield } from "lucide-react";
import { listMemoryScopes } from "../api.js";
import { Button, PageHeader } from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";
import MemoryManager from "../features/MemoryManager.jsx";
import RolesManager from "../features/RolesManager.jsx";

export default function MemoryView({ subnav = null, initialMemoryFilter = null, sub = "scopes", initialLayer = "all", initialRoleId = null, container = null, onAddAgent = null }) {
  const [scopes, setScopes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const loadScopes = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listMemoryScopes();
      setScopes(res?.scopes || []);
      setLoadError(null);
    } catch (ex) {
      setLoadError(ex?.message || "Failed to load memory scopes");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (sub !== "roles") loadScopes();
  }, [loadScopes, sub]);

  if (sub === "roles") {
    return (
      <div className="pb-view scroll-thin page-shell" data-view="roles">
        <div className="pb-view-inner page-shell-inner">
          <RolesManager subnav={subnav} container={container} initialRoleId={initialRoleId} onChanged={loadScopes} onAddAgent={onAddAgent} />
        </div>
      </div>
    );
  }

  return (
    <div className="pb-view scroll-thin page-shell" data-view="memory">
      <div className="pb-view-inner page-shell-inner">
        <PageHeader
          icon={Database}
          title="Memory"
          subtitle="Facts and rules that agents reuse across missions"
          actions={<Button variant="ghost" size="md" onClick={loadScopes} disabled={loading} title="Refresh memory" aria-label="Refresh memory"><RefreshCw size={14} strokeWidth={1.75} className={loading ? "animate-spin" : ""} /></Button>}
        />
        {subnav}

        {loadError ? (
          <LoadError
            title="memory"
            message={loadError}
            onRetry={loadScopes}
          />
        ) : (
          <MemoryManager
            key={initialMemoryFilter ? (initialMemoryFilter.scopeId || initialMemoryFilter.layer) : "memory"}
            scopes={scopes}
            project={null}
            initialLayer={initialMemoryFilter ? "all" : initialLayer}
            initialMemoryFilter={initialMemoryFilter}
            showScopeCrud
            onRefresh={loadScopes}
            container={container}
          />
        )}
      </div>
    </div>
  );
}
