import React from "react";
import "./Input.css";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  leftIcon?: React.ReactNode;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  function Input({ leftIcon, className = "", ...rest }, ref) {
    if (leftIcon) {
      return (
        <div className="uiInputWrapper">
          <span className="uiInputIconLeft" aria-hidden="true">{leftIcon}</span>
          <input
            ref={ref}
            className={["uiInput", "uiInputHasLeftIcon", className].filter(Boolean).join(" ")}
            {...rest}
          />
        </div>
      );
    }

    return (
      <input
        ref={ref}
        className={["uiInput", className].filter(Boolean).join(" ")}
        {...rest}
      />
    );
  }
);
