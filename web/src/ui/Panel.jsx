import React from "react";

export function Panel({ as: Tag = "div", hover = false, solid = false, className = "", ...props }) {
  const skin = solid ? "panel-solid" : "glass";
  return <Tag className={skin + (hover ? " glass-hover" : "") + (className ? " " + className : "")} {...props} />;
}
