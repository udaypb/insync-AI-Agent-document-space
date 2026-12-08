"use client";

import { Check, Clock, Mail, Monitor, PenLine, User } from "lucide-react";
import type React from "react";
import { Button, Input } from "../ui/index.js";
import type { CurrentUser, UserPreferences } from "../../lib/auth-client.js";
import "./ProfilePreferencesForm.css";

export type ProfilePreferencesFormValues = {
  displayName: string;
  preferences: Required<UserPreferences>;
};

type ProfilePreferencesFormProps = {
  user: CurrentUser;
  values: ProfilePreferencesFormValues;
  onChange: (values: ProfilePreferencesFormValues) => void;
  onSubmit: () => void;
  submitLabel: string;
  isSaving?: boolean;
  error?: string;
  savedMessage?: string;
  variant?: "onboarding" | "settings";
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
};

export function suggestedDisplayName(user: CurrentUser): string {
  const emailLocalPart = user.email?.split("@", 1)[0]?.trim();
  return emailLocalPart || user.displayName || user.userId;
}

export function profilePreferencesFromUser(user: CurrentUser): ProfilePreferencesFormValues {
  const preferences = user.preferences ?? {};
  return {
    displayName: user.onboardingCompleted ? (user.displayName || user.email || suggestedDisplayName(user)) : suggestedDisplayName(user),
    preferences: {
      defaultDocumentView: preferences.defaultDocumentView === "markdown" ? "markdown" : "rich_text",
      agentSuggestionMode: preferences.agentSuggestionMode === "comments_only" ? "comments_only" : "review_first",
      emailDigest: preferences.emailDigest === "daily" || preferences.emailDigest === "weekly" ? preferences.emailDigest : "none",
    },
  };
}

export function ProfilePreferencesForm({
  user,
  values,
  onChange,
  onSubmit,
  submitLabel,
  isSaving = false,
  error,
  savedMessage,
  variant = "settings",
  secondaryAction,
}: ProfilePreferencesFormProps) {
  const setPreference = <Key extends keyof Required<UserPreferences>>(key: Key, value: Required<UserPreferences>[Key]) => {
    onChange({
      ...values,
      preferences: {
        ...values.preferences,
        [key]: value,
      },
    });
  };

  return (
    <form
      className={`profilePreferences profilePreferences--${variant}`}
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="profilePreferencesIdentity">
        <div className="profilePreferencesAvatar" aria-hidden="true">
          <User size={22} />
        </div>
        <div>
          <p className="profilePreferencesKicker">{user.email || "Insync account"}</p>
          <h4 className="profilePreferencesTitle">Human profile</h4>
        </div>
      </div>

      <label className="profilePreferencesField">
        <span className="profilePreferencesLabel">Display name</span>
        <Input
          value={values.displayName}
          placeholder={user.email || "Your name"}
          onChange={event => onChange({ ...values, displayName: event.target.value })}
          maxLength={80}
          autoFocus={variant === "onboarding"}
        />
        <span className="profilePreferencesHint">Shown on comments, workspace activity, document ownership, and audit-friendly UI.</span>
      </label>

      <div className="profilePreferencesGrid" role="group" aria-label="Account preferences">
        <PreferenceSelect
          icon={<Monitor size={16} />}
          label="Default document view"
          description="Choose the editor mode new documents should prefer."
          value={values.preferences.defaultDocumentView}
          onChange={value => setPreference("defaultDocumentView", value as Required<UserPreferences>["defaultDocumentView"])}
          options={[
            ["rich_text", "Rich Text"],
            ["markdown", "Markdown"],
          ]}
        />
        <PreferenceSelect
          icon={<PenLine size={16} />}
          label="Agent suggestions"
          description="Set how agent edits should arrive for human review."
          value={values.preferences.agentSuggestionMode}
          onChange={value => setPreference("agentSuggestionMode", value as Required<UserPreferences>["agentSuggestionMode"])}
          options={[
            ["review_first", "Proposed edits for review"],
            ["comments_only", "Comments before edits"],
          ]}
        />
        <PreferenceSelect
          icon={<Mail size={16} />}
          label="Activity digest"
          description="Pick the email summary cadence for workspace activity."
          value={values.preferences.emailDigest}
          onChange={value => setPreference("emailDigest", value as Required<UserPreferences>["emailDigest"])}
          options={[
            ["none", "No digest"],
            ["daily", "Daily summary"],
            ["weekly", "Weekly summary"],
          ]}
        />
      </div>

      {(error || savedMessage) && (
        <div className={error ? "profilePreferencesMessage profilePreferencesMessage--error" : "profilePreferencesMessage profilePreferencesMessage--success"}>
          {error ? null : <Check size={14} />}
          {error || savedMessage}
        </div>
      )}

      <div className="profilePreferencesActions">
        {secondaryAction && (
          <Button type="button" variant="ghost" onClick={secondaryAction.onClick} disabled={isSaving}>
            <Clock size={15} />
            {secondaryAction.label}
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={isSaving || !values.displayName.trim()}>
          {isSaving ? "Saving..." : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function PreferenceSelect({
  icon,
  label,
  description,
  value,
  options,
  onChange,
}: {
  icon: React.ReactNode;
  label: string;
  description: string;
  value: string;
  options: Array<[string, string]>;
  onChange: (value: string) => void;
}) {
  return (
    <label className="profilePreferenceCard">
      <span className="profilePreferenceIcon">{icon}</span>
      <span className="profilePreferenceCopy">
        <span className="profilePreferenceLabel">{label}</span>
        <span className="profilePreferenceDescription">{description}</span>
      </span>
      <select className="profilePreferenceSelect" value={value} onChange={event => onChange(event.target.value)}>
        {options.map(([optionValue, labelText]) => (
          <option key={optionValue} value={optionValue}>{labelText}</option>
        ))}
      </select>
    </label>
  );
}
