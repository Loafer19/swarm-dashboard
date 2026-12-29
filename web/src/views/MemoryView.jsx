import React, { useCallback, useEffect, useState } from "react";
import { Database, RefreshCw } from "lucide-react";
import { listMemoryScopes } from "../api.js";
import { Button } from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";
import MemoryManager from "../features/MemoryManager.jsx";

export default function MemoryView({ initialLayer = "all", container = null }) {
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

  useEffect(() => { loadScopes(); }, [loadScopes]);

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
            scopes={scopes}
            project={null}
            initialLayer={initialLayer}
            showScopeCrud
            onRefresh={loadScopes}
            container={container}
          />
        )}
      </div>
    </div>
  );
}
