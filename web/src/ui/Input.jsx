import React from "react";

export function Input({ className = "", ...props }) {
  return <input className={"ui-input" + (className ? " " + className : "")} {...props} />;
}

export function Textarea({ className = "", ...props }) {
  return <textarea className={"ui-input ui-textarea" + (className ? " " + className : "")} {...props} />;
}
