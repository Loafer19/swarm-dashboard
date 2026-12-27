import React from "react";
import { Box, Flame, Grid2x2, Tag } from "lucide-react";
import { Button } from "../ui/index.js";

export default function SceneSwitch({ allow3d = true, sceneMode, setSceneMode, showLabels, setShowLabels, heatmap, setHeatmap }) {
  return (
    <>
      {allow3d && <div className="glass p-0.5 flex" role="group" aria-label="Scene">
        <Button variant={sceneMode === "3d" ? "primary" : "ghost"} size="sm" onClick={() => setSceneMode("3d")}><Box size={14} strokeWidth={1.75} />3D</Button>
        <Button variant={sceneMode === "2d" ? "primary" : "ghost"} size="sm" onClick={() => setSceneMode("2d")}><Grid2x2 size={14} strokeWidth={1.75} />2D</Button>
      </div>}
      <Button variant={showLabels ? "secondary" : "ghost"} size="sm" aria-pressed={showLabels} onClick={() => setShowLabels((v) => !v)} className={showLabels ? "border-accent/40 text-orange-300" : ""}><Tag size={14} strokeWidth={1.75} />labels {showLabels ? "on" : "off"}</Button>
      {setHeatmap && (
        <Button variant={heatmap ? "secondary" : "ghost"} size="sm" aria-pressed={!!heatmap} onClick={() => setHeatmap((v) => !v)} className={heatmap ? "border-accent/40 text-orange-300" : ""}><Flame size={14} strokeWidth={1.75} />heatmap {heatmap ? "on" : "off"}</Button>
      )}
    </>
  );
}
