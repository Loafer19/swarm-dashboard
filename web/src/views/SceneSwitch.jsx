import React from "react";

export default function SceneSwitch({ sceneMode, setSceneMode, showLabels, setShowLabels, heatmap, setHeatmap }) {
  return (
    <>
      <div className="glass p-0.5 flex" role="group" aria-label="Scene">
        <button type="button" onClick={() => setSceneMode("3d")} className={"h-7 px-2.5 rounded mono text-[11px] " + (sceneMode === "3d" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>3D</button>
        <button type="button" onClick={() => setSceneMode("2d")} className={"h-7 px-2.5 rounded mono text-[11px] " + (sceneMode === "2d" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>2D</button>
      </div>
      <button type="button" onClick={() => setShowLabels((v) => !v)} aria-pressed={showLabels} className={"mono text-[11px] h-7 px-2.5 rounded-md border glass " + (showLabels ? "text-orange-300 border-accent/40" : "text-white/60 hover:text-white")}>labels {showLabels ? "on" : "off"}</button>
      {setHeatmap && (
        <button type="button" onClick={() => setHeatmap((v) => !v)} aria-pressed={!!heatmap} className={"mono text-[11px] h-7 px-2.5 rounded-md border glass " + (heatmap ? "text-orange-300 border-accent/40" : "text-white/60 hover:text-white")}>heatmap {heatmap ? "on" : "off"}</button>
      )}
    </>
  );
}
