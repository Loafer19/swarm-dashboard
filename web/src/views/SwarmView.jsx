import React, { Suspense, lazy } from "react";
import { useGraphReplay } from "../replay.js";
import Scrubber, { HeatLegend } from "../features/Scrubber.jsx";
import Swarm2D from "./Swarm2D.jsx";

// Three.js lives only in this chunk; it is fetched when the 3D plugin is on and 3D is selected.
const Swarm3D = lazy(() => import("./Swarm3D.jsx"));

export default function SwarmView(props) {
  const { plugins = {} } = props;
  const allow3d = !!plugins["swarm-3d"];
  const showScrubber = !!plugins["scrubber-24h"];
  const replay = useGraphReplay(props.state);
  const shown = showScrubber ? (replay.displayState || props.state) : props.state;
  const sceneMode = allow3d && props.sceneMode === "3d" ? "3d" : "2d";
  const shared = { ...props, state: shown, sceneMode, allow3d };
  return (
    <div className={"h-full relative " + (props.heatmap ? "heatmap-on" : "")} data-scene={sceneMode}>
      {sceneMode === "3d" ? (
        <Suspense fallback={<div className="h-full flex items-center justify-center mono text-[11px] text-white/40">loading 3D…</div>}>
          <Swarm3D {...shared} />
        </Suspense>
      ) : (
        <Swarm2D {...shared} />
      )}
      {props.heatmap && <div className="graph-legend"><HeatLegend /></div>}
      {showScrubber && <Scrubber replay={replay} />}
    </div>
  );
}
