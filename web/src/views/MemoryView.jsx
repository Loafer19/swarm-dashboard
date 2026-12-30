import React, { useCallback, useEffect, useState } from "react";
import { Database, RefreshCw, Shield } from "lucide-react";
import { listMemoryScopes } from "../api.js";
import { Button } from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";
import MemoryManager from "../features/MemoryManager.jsx";
import RolesManager from "../features/RolesManager.jsx";

export default function MemoryView({ initialMemoryFilter = null, sub = "scopes", initialLayer = "all", initialRoleId = null, container = null }) {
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
      <div className="pb-view scroll-thin" data-view="roles">
        <div className="pb-view-inner space-y-4">
          <div className="pb-top">
            <div className="min-w-0">
              <h2 className="pb-h2"><Shield size={16} strokeWidth={1.75} /> Roles</h2>
            </div>
          </div>
          <RolesManager container={container} initialRoleId={initialRoleId} onChanged={loadScopes} />
        </div>
      </div>
    );
  }

  return (
    <div className="pb-view scroll-thin" data-view="memory">
      <div className="pb-view-inner space-y-4">
        <div className="pb-top">
          <div className="min-w-0">
            <h2 className="pb-h2"><Database size={16} strokeWidth={1.75} /> Memory</h2>
            <p className="nodes-lead">
              Global, domain, role handbook, and project scopes shared across missions
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={loadScopes} disabled={loading}>
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} /> Refresh
          </Button>
        </div>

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
