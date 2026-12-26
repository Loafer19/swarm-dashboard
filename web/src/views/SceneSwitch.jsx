import React from "react";

export default function SceneSwitch({ sceneMode, setSceneMode, showLabels, setShowLabels }) {
  return (
    <>
      <div className="glass p-0.5 flex">
        <button onClick={() => setSceneMode("3d")} className={"px-2.5 py-1 rounded mono text-[11px] " + (sceneMode === "3d" ? "bg-accent text-black font-bold" : "text-white/60")}>3D</button>
        <button onClick={() => setSceneMode("2d")} className={"px-2.5 py-1 rounded mono text-[11px] " + (sceneMode === "2d" ? "bg-accent text-black font-bold" : "text-white/60")}>2D</button>
      </div>
      <button onClick={() => setShowLabels((v) => !v)} className={"mono text-[11px] px-2.5 py-1 rounded-md border glass " + (showLabels ? "text-orange-300 border-accent/40" : "text-white/60")}>labels {showLabels ? "on" : "off"}</button>
    </>
  );
}
