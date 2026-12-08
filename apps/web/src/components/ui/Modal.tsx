import React from "react";
import "./Modal.css";

export type ModalSize = "sm" | "md" | "lg";

export function Modal({
  isOpen,
  onClose,
  title,
  children,
  isDismissible = true,
  showCloseButton = true,
  size = "md",
}: {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  isDismissible?: boolean;
  showCloseButton?: boolean;
  size?: ModalSize;
}) {
  if (!isOpen) return null;

  return (
    <div className="uiModalScrim" onClick={isDismissible ? onClose : undefined}>
      <div className={`uiModalContent uiModalContent--${size}`} onClick={(e) => e.stopPropagation()}>
        <div className="uiModalHeader">
          <h3>{title}</h3>
          {showCloseButton && (
            <button
              type="button"
              onClick={isDismissible ? onClose : undefined}
              className="uiModalCloseBtn"
              aria-label={isDismissible ? "Close modal" : "Complete setup before closing"}
              disabled={!isDismissible}
              title={isDismissible ? "Close" : "Complete setup before closing"}
            >
              ×
            </button>
          )}
        </div>
        <div className="uiModalBody">
          {children}
        </div>
      </div>
    </div>
  );
}
