import React from "react";

const VARIANTS = {
  primary: "ui-btn-primary",
  secondary: "ui-btn-secondary",
  ghost: "ui-btn-ghost",
  danger: "ui-btn-danger",
};

const SIZES = {
  sm: "ui-btn-sm",
  md: "ui-btn-md",
};

export function Button({ variant = "secondary", size = "sm", className = "", type = "button", ...props }) {
  return (
    <button type={type} className={"ui-btn " + (VARIANTS[variant] || VARIANTS.secondary) + " " + (SIZES[size] || SIZES.sm) + (className ? " " + className : "")} {...props} />
  );
}
