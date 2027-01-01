import React from "react";

export function Input({ className = "", ...props }) {
  return <input className={"ui-input" + (className ? " " + className : "")} {...props} />;
}

export function Textarea({ className = "", ...props }) {
  return <textarea className={"ui-input ui-textarea" + (className ? " " + className : "")} {...props} />;
}

export function Field({ label, hint, error, required = false, children, className = "" }) {
  return (
    <label className={"ui-field" + (error ? " is-error" : "") + (className ? " " + className : "")}>
      <span className="ui-field-label">
        {label}
        {required ? <span className="ui-field-req" aria-hidden="true">*</span> : null}
      </span>
      {children}
      {error ? <span className="ui-field-error" role="alert">{error}</span> : hint ? <span className="ui-field-hint">{hint}</span> : null}
    </label>
  );
}
