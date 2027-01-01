import React from "react";
import { Box, Flame, Grid2x2, Tag } from "lucide-react";
import { Segmented } from "../ui/index.js";

export default function SceneSwitch({ allow3d = true, sceneMode, setSceneMode, showLabels, setShowLabels, heatmap, setHeatmap }) {
  const overlays = [
    { value: "labels", label: "Labels", icon: Tag, selected: !!showLabels, onSelect: () => setShowLabels((v) => !v), tooltip: "Show node names" },
  ];
  if (setHeatmap) overlays.push({ value: "heat", label: "Heat", icon: Flame, selected: !!heatmap, onSelect: () => setHeatmap((v) => !v), tooltip: "Colour nodes by activity" });
  return (
    <>
      {allow3d && (
        <Segmented
          ariaLabel="Scene"
          options={[
            { value: "3d", label: "3D", icon: Box, selected: sceneMode === "3d", onSelect: () => setSceneMode("3d"), tooltip: "Orbit the swarm" },
            { value: "2d", label: "2D", icon: Grid2x2, selected: sceneMode === "2d", onSelect: () => setSceneMode("2d"), tooltip: "Flat graph" },
          ]}
        />
      )}
      <Segmented ariaLabel="Graph overlays" toggles options={overlays} />
    </>
  );
}
