"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  FIELD_TYPES,
  dedupeFieldKey,
  makeClientId,
  normalizeFieldKey,
  splitCommaList,
  type AttendanceDocumentSummary,
  type AttendanceRecord,
  type AuthUser,
  type CrowdLogEvent,
  type DraftField,
  type EventMember,
  type EventMemberRole,
  type EventDraft,
  type EventRecordAnalytics,
  type FieldType,
  type MockExtractionResult,
  type OcrFieldSuggestion,
  type RecordCellValue,
  type TemplateField,
} from "@crowdlog/shared";
import {
  addEventReviewer,
  approveAttendanceRecord,
  createEvent,
  createTemplateField,
  deleteAttendanceDocument,
  deleteEvent,
  extractDocument,
  getCurrentSession,
  getEventRecordAnalytics,
  listDocuments,
  listEvents,
  listRecords,
  mockExtractRecords,
  rejectAttendanceRecord,
  replaceAttendanceDocument,
  removeEventMember,
  requestEmailOtp,
  signIn as apiSignIn,
  signOut as apiSignOut,
  updateAttendanceRecord,
  updateEvent,
  updateEventMember,
  uploadAttendanceDocument,
  verifyEmailOtp,
  type AuthOtpMode,
  type CreateEventPayload,
  type UpdateEventPayload,
} from "@/lib/api-client";
import { isValidEmailAddress } from "@/lib/email-validation";
import { isValidPhoneNumber } from "@/lib/phone-validation";
import type { AuthDraft } from "./auth-modal";
import { AuthPanel } from "./template-builder/auth-panel";
import {
  EVENT_ROLE_LABELS,
  FIELD_TYPE_LABELS,
} from "./template-builder/constants";
import { canManageEvent, eventRoleForUser } from "./template-builder/event-access";
import { ReviewWorkspace } from "./template-builder/review-workspace";
import type {
  DocumentExtractionOptions,
  StatusMessage,
} from "./template-builder/types";
import {
  createDataOnlyXlsxBlob,
  downloadBlob,
  toFileSlug,
  valueToString,
} from "./template-builder/review-utils";
import { WebsiteHelpDialog } from "./help-dialog";

const PORTFOLIO_DEMO_EVENT_TITLE = "Portfolio Demo: Computer Science Seminar";
const PORTFOLIO_DEMO_OWNER_EMAIL = "owner.demo@crowdlog.local";
const PORTFOLIO_DEMO_OWNER_NAME = "Amina Okafor";
const MIN_PASSWORD_LENGTH = 6;

const starterDraft: EventDraft = {
  title: "",
  description: "",
  eventDate: "",
  templateName: "",
  fields: [],
};

function createBlankField(existingKeys: string[]): DraftField {
  const key = dedupeFieldKey("new_field", existingKeys);

  return {
    id: makeClientId("field"),
    label: "New Field",
    key,
    type: "text",
    required: false,
    sortOrder: existingKeys.length + 1,
    aliasesText: "",
    optionsText: "",
  };
}

function reorderFields(fields: DraftField[]) {
  return fields.map((field, index) => ({
    ...field,
    sortOrder: index + 1,
  }));
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Please try again.";
}

function fieldUsesOptions(type: FieldType) {
  return type === "select" || type === "multi_select";
}

function fieldFromDraft(field: DraftField, index: number): TemplateField {
  return {
    id: field.id,
    label: field.label.trim(),
    key: field.key,
    type: field.type,
    required: field.required,
    sortOrder: index + 1,
    aliases: splitCommaList(field.aliasesText),
    options: fieldUsesOptions(field.type) ? splitCommaList(field.optionsText) : [],
  };
}

function fieldToDraft(field: TemplateField): DraftField {
  return {
    ...field,
    aliasesText: field.aliases.join(", "),
    optionsText: field.options.join(", "),
  };
}

function eventToDraft(event: CrowdLogEvent): EventDraft {
  return {
    title: event.title,
    description: event.description,
    eventDate: event.eventDate,
    templateName: event.template.name,
    fields: event.template.fields.map(fieldToDraft),
  };
}

function mergeTemplateFieldsIntoDraft(
  draft: EventDraft,
  fields: TemplateField[],
): EventDraft {
  const currentFieldsById = new Map(
    draft.fields.map((field) => [field.id, field]),
  );
  const currentFieldsByKey = new Map(
    draft.fields.map((field) => [field.key, field]),
  );

  return {
    ...draft,
    fields: fields.map((field) => {
      const currentField =
        currentFieldsById.get(field.id) ?? currentFieldsByKey.get(field.key);

      if (!currentField) {
        return fieldToDraft(field);
      }

      return {
        ...currentField,
        id: field.id,
        key: field.key,
        sortOrder: field.sortOrder,
      };
    }),
  };
}

function addFieldToEvent(
  event: CrowdLogEvent,
  field: TemplateField,
): CrowdLogEvent {
  return {
    ...event,
    template: {
      ...event.template,
      fields: [...event.template.fields, field].sort(
        (left, right) => left.sortOrder - right.sortOrder,
      ),
    },
  };
}

function shouldOpenPortfolioDemo() {
  if (typeof window === "undefined") {
    return false;
  }

  return new URLSearchParams(window.location.search).get("portfolioDemo") === "1";
}

function requestedInviteEventId() {
  if (typeof window === "undefined") {
    return null;
  }

  return new URLSearchParams(window.location.search).get("eventId")?.trim() || null;
}

function requestedInviteEmail() {
  if (typeof window === "undefined") {
    return null;
  }

  return (
    new URLSearchParams(window.location.search)
      .get("reviewerEmail")
      ?.trim()
      .toLowerCase() || null
  );
}

function findPortfolioDemoEvent(events: CrowdLogEvent[]) {
  if (!shouldOpenPortfolioDemo()) {
    return null;
  }

  return events.find((event) => event.title === PORTFOLIO_DEMO_EVENT_TITLE) ?? null;
}

function findInviteEvent(events: CrowdLogEvent[]) {
  const eventId = requestedInviteEventId();

  if (!eventId) {
    return null;
  }

  return events.find((event) => event.id === eventId) ?? null;
}

function portfolioDemoMissingStatus(): StatusMessage {
  return {
    tone: "error",
    text: "Portfolio demo event not found. Run npm run seed:portfolio, then sign in as owner.demo@crowdlog.local.",
  };
}

function inviteEventMissingStatus(): StatusMessage {
  return {
    tone: "error",
    text: "This invited event is not available for the signed-in account.",
  };
}

export function TemplateBuilder() {
  const [hasHydrated, setHasHydrated] = useState(false);
  const [draft, setDraft] = useState<EventDraft>(starterDraft);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [authDraft, setAuthDraft] = useState<AuthDraft>({
    email: "",
    name: "",
    phone: "",
    password: "",
  });
  const [isLoadingSession, setIsLoadingSession] = useState(true);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [savedEvents, setSavedEvents] = useState<CrowdLogEvent[]>([]);
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [isLoadingEvents, setIsLoadingEvents] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [authStatus, setAuthStatus] = useState<StatusMessage>(null);
  const [reviewEvent, setReviewEvent] = useState<CrowdLogEvent | null>(null);
  const [documents, setDocuments] = useState<AttendanceDocumentSummary[]>([]);
  const [selectedDocumentId, setSelectedDocumentId] = useState("");
  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [recordAnalytics, setRecordAnalytics] =
    useState<EventRecordAnalytics | null>(null);
  const [isLoadingDocuments, setIsLoadingDocuments] = useState(false);
  const [isUploadingDocument, setIsUploadingDocument] = useState(false);
  const [replacingDocumentId, setReplacingDocumentId] = useState<string | null>(
    null,
  );
  const [deletingDocumentIds, setDeletingDocumentIds] = useState<string[]>([]);
  const [isLoadingRecords, setIsLoadingRecords] = useState(false);
  const [isMockExtracting, setIsMockExtracting] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);
  const [busyRecordIds, setBusyRecordIds] = useState<string[]>([]);
  const [deletingEventIds, setDeletingEventIds] = useState<string[]>([]);
  const [memberDraft, setMemberDraft] = useState({ email: "", name: "" });
  const [isAddingReviewer, setIsAddingReviewer] = useState(false);
  const [removingMemberIds, setRemovingMemberIds] = useState<string[]>([]);
  const [updatingMemberIds, setUpdatingMemberIds] = useState<string[]>([]);
  const [fieldSuggestions, setFieldSuggestions] = useState<OcrFieldSuggestion[]>(
    [],
  );
  const [addingFieldKeys, setAddingFieldKeys] = useState<string[]>([]);
  const [reviewStatus, setReviewStatus] = useState<StatusMessage>(null);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const reviewEventId = reviewEvent?.id;

  useEffect(() => {
    setHasHydrated(true);
  }, []);

  useEffect(() => {
    let shouldIgnore = false;

    async function loadSession() {
      try {
        const session = await getCurrentSession();

        if (!shouldIgnore) {
          setCurrentUser(session.user);
          setAuthDraft((currentDraft) => ({
            ...currentDraft,
            email:
              session.user?.email ??
              requestedInviteEmail() ??
              currentDraft.email,
            name: session.user?.name ?? currentDraft.name,
            phone: session.user?.phone ?? currentDraft.phone,
          }));
        }

        const invitedEmail = requestedInviteEmail();

        if (
          session.user &&
          invitedEmail &&
          session.user.email.trim().toLowerCase() !== invitedEmail
        ) {
          if (!shouldIgnore) {
            setStatus({
              tone: "info",
              text: `This invitation was sent to ${invitedEmail}. Sign out to continue with that account.`,
            });
          }
          return;
        }

        if (!session.user) {
          if (!shouldIgnore) {
            if (shouldOpenPortfolioDemo()) {
              setAuthDraft({
                email: PORTFOLIO_DEMO_OWNER_EMAIL,
                name: PORTFOLIO_DEMO_OWNER_NAME,
                phone: "",
                password: "",
              });
            }
            setSavedEvents([]);
            setRecordAnalytics(null);
            setStatus({
              tone: "info",
              text: shouldOpenPortfolioDemo()
                ? "Sign in to open the portfolio demo event."
                : requestedInviteEventId()
                  ? "Sign in with the invited email address to open this event."
                : "Sign in to load your events.",
            });
          }
          return;
        }

        const events = await listEvents();
        const portfolioDemoEvent = findPortfolioDemoEvent(events);
        const inviteEvent = findInviteEvent(events);
        const requestedEvent = portfolioDemoEvent ?? inviteEvent;

        if (!shouldIgnore) {
          setSavedEvents(events);
          setStatus(null);

          if (requestedEvent) {
            setDraft(eventToDraft(requestedEvent));
            setEditingEventId(requestedEvent.id);
            setReviewEvent(requestedEvent);
            setIsLoadingRecords(true);
            setIsLoadingDocuments(true);
            setFieldSuggestions([]);
            setReviewStatus({
              tone: "info",
              text: portfolioDemoEvent
                ? "Loading portfolio demo event."
                : "Loading invited event.",
            });
          }

          if (shouldOpenPortfolioDemo() && !portfolioDemoEvent) {
            setStatus(portfolioDemoMissingStatus());
          } else if (requestedInviteEventId() && !inviteEvent) {
            setStatus(inviteEventMissingStatus());
          }
        }

        if (requestedEvent) {
          try {
            const [nextDocuments, nextRecords, nextAnalytics] = await Promise.all([
              listDocuments(requestedEvent.id),
              listRecords(requestedEvent.id),
              getEventRecordAnalytics(requestedEvent.id),
            ]);

            if (!shouldIgnore) {
              setDocuments(nextDocuments);
              setSelectedDocumentId(nextDocuments[0]?.id ?? "");
              setRecords(nextRecords);
              setRecordAnalytics(nextAnalytics);
              setReviewStatus({
                tone: "success",
                text: portfolioDemoEvent
                  ? "Portfolio demo loaded."
                  : "Invited event loaded.",
              });
            }
          } catch {
            if (!shouldIgnore) {
              setDocuments([]);
              setSelectedDocumentId("");
              setRecords([]);
              setRecordAnalytics(null);
              setReviewStatus({
                tone: "error",
                text: "Could not load the portfolio demo event.",
              });
            }
          } finally {
            if (!shouldIgnore) {
              setIsLoadingRecords(false);
              setIsLoadingDocuments(false);
            }
          }
        }
      } catch {
        if (!shouldIgnore) {
          setStatus({
            tone: "error",
            text: "Could not load your session from the API.",
          });
        }
      } finally {
        if (!shouldIgnore) {
          setIsLoadingSession(false);
          setIsLoadingEvents(false);
        }
      }
    }

    void loadSession();

    return () => {
      shouldIgnore = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.location.hash) {
      return;
    }

    const targetId = window.location.hash.slice(1);

    window.setTimeout(() => {
      document.getElementById(targetId)?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    }, 0);
  }, []);

  useEffect(() => {
    if (!reviewEventId) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      document.getElementById("portfolio-review-workspace")?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    }, 80);

    return () => window.clearTimeout(timeoutId);
  }, [reviewEventId]);

  const templateFields = useMemo(
    () =>
      draft.fields
        .filter((field) => field.label.trim())
        .map((field, index) => fieldFromDraft(field, index)),
    [draft.fields],
  );

  const canManageReviewEvent = canManageEvent(reviewEvent, currentUser);
  const editingEvent = useMemo(() => {
    if (!editingEventId) {
      return null;
    }

    return (
      savedEvents.find((event) => event.id === editingEventId) ??
      (reviewEvent?.id === editingEventId ? reviewEvent : null)
    );
  }, [editingEventId, reviewEvent, savedEvents]);
  const isEditingExistingEvent = editingEventId !== null;
  const canSaveDraft =
    !isEditingExistingEvent ||
    (editingEvent ? canManageEvent(editingEvent, currentUser) : false);

  function validateAuthDraft(mode: AuthOtpMode) {
    const email = authDraft.email.trim();
    const name = authDraft.name.trim();
    const phone = authDraft.phone.trim();
    const password = authDraft.password;

    if (!email) {
      setAuthStatus({ tone: "error", text: "Email is required to sign in." });
      return;
    }

    if (!isValidEmailAddress(email)) {
      setAuthStatus({ tone: "error", text: "Enter a valid email address." });
      return;
    }

    const invitedEmail = requestedInviteEmail();

    if (invitedEmail && email.toLowerCase() !== invitedEmail) {
      setAuthStatus({
        tone: "error",
        text: `Sign in with the invited email address: ${invitedEmail}`,
      });
      return;
    }

    if (!password) {
      setAuthStatus({
        tone: "error",
        text:
          mode === "sign-up"
            ? "Password is required to create an account."
            : "Password is required to sign in.",
      });
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      setAuthStatus({
        tone: "error",
        text: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    if (mode === "sign-up" && !name) {
      setAuthStatus({
        tone: "error",
        text: "Name is required to create an account.",
      });
      return;
    }

    if (mode === "sign-up" && !phone) {
      setAuthStatus({
        tone: "error",
        text: "Phone number is required to create an account.",
      });
      return;
    }

    if (mode === "sign-up" && !isValidPhoneNumber(phone)) {
      setAuthStatus({ tone: "error", text: "Enter a valid phone number." });
      return;
    }

    return { email, name, phone, password };
  }

  async function requestAuthOtp() {
    const authProfile = validateAuthDraft("sign-up");

    if (!authProfile) {
      return false;
    }

    setIsSigningIn(true);
    setAuthStatus({ tone: "info", text: "Sending verification code." });

    try {
      await requestEmailOtp({
        mode: "sign-up",
        email: authProfile.email,
        name: authProfile.name || undefined,
        phone: authProfile.phone || undefined,
      });
      setAuthStatus({ tone: "success", text: "Verification code sent." });

      return true;
    } catch (error) {
      setAuthStatus({
        tone: "error",
        text: `Could not send code. ${getErrorMessage(error)}`,
      });

      return false;
    } finally {
      setIsSigningIn(false);
    }
  }

  async function verifyAuthOtp(token: string) {
    const authProfile = validateAuthDraft("sign-up");

    if (!authProfile) {
      return false;
    }

    setIsSigningIn(true);
    setAuthStatus({ tone: "info", text: "Verifying email." });

    try {
      const session = await verifyEmailOtp({
        email: authProfile.email,
        token,
        name: authProfile.name || undefined,
        phone: authProfile.phone || undefined,
        password: authProfile.password,
      });
      const events = await listEvents();
      const portfolioDemoEvent = findPortfolioDemoEvent(events);
      const inviteEvent = findInviteEvent(events);
      const requestedEvent = portfolioDemoEvent ?? inviteEvent;

      setCurrentUser(session.user);
      setAuthDraft({
        email: session.user.email,
        name: session.user.name ?? authProfile.name,
        phone: session.user.phone ?? authProfile.phone,
        password: "",
      });
      setSavedEvents(events);
      setAuthStatus(null);
      setStatus({ tone: "success", text: "Account created and signed in." });

      if (requestedEvent) {
        setDraft(eventToDraft(requestedEvent));
        setEditingEventId(requestedEvent.id);
        await selectReviewEvent(requestedEvent);
      } else if (shouldOpenPortfolioDemo()) {
        setStatus(portfolioDemoMissingStatus());
      } else if (requestedInviteEventId()) {
        setStatus(inviteEventMissingStatus());
      }

      return true;
    } catch (error) {
      setAuthStatus({
        tone: "error",
        text: `Could not verify code. ${getErrorMessage(error)}`,
      });

      return false;
    } finally {
      setIsSigningIn(false);
      setIsLoadingEvents(false);
    }
  }

  async function signIn() {
    const authProfile = validateAuthDraft("sign-in");

    if (!authProfile) {
      return false;
    }

    setIsSigningIn(true);
    setAuthStatus({ tone: "info", text: "Signing in." });

    try {
      const session = await apiSignIn({
        email: authProfile.email,
        password: authProfile.password,
      });
      const events = await listEvents();
      const portfolioDemoEvent = findPortfolioDemoEvent(events);
      const inviteEvent = findInviteEvent(events);
      const requestedEvent = portfolioDemoEvent ?? inviteEvent;

      setCurrentUser(session.user);
      setAuthDraft({
        email: session.user.email,
        name: session.user.name ?? "",
        phone: session.user.phone ?? "",
        password: "",
      });
      setSavedEvents(events);
      setAuthStatus(null);
      setStatus({ tone: "success", text: "Signed in." });

      if (requestedEvent) {
        setDraft(eventToDraft(requestedEvent));
        setEditingEventId(requestedEvent.id);
        await selectReviewEvent(requestedEvent);
      } else if (shouldOpenPortfolioDemo()) {
        setStatus(portfolioDemoMissingStatus());
      } else if (requestedInviteEventId()) {
        setStatus(inviteEventMissingStatus());
      }

      return true;
    } catch (error) {
      setAuthStatus({
        tone: "error",
        text: `Could not sign in. ${getErrorMessage(error)}`,
      });

      return false;
    } finally {
      setIsSigningIn(false);
      setIsLoadingEvents(false);
    }
  }

  async function signOut() {
    setIsSigningIn(true);

    try {
      await apiSignOut();
    } catch {
      // Clearing local state is still the least surprising result for sign out.
    } finally {
      setCurrentUser(null);
      setSavedEvents([]);
      setEditingEventId(null);
      setReviewEvent(null);
      setDocuments([]);
      setSelectedDocumentId("");
      setRecords([]);
      setRecordAnalytics(null);
      setMemberDraft({ email: "", name: "" });
      setRemovingMemberIds([]);
      setFieldSuggestions([]);
      setReviewStatus(null);
      setStatus({ tone: "info", text: "Signed out." });
      setAuthStatus(null);
      setAuthDraft((currentDraft) => ({
        ...currentDraft,
        email: requestedInviteEmail() ?? currentDraft.email,
        password: "",
      }));
      setIsLoadingEvents(false);
      setIsSigningIn(false);
    }
  }

  function updateDraft<K extends keyof EventDraft>(
    key: K,
    value: EventDraft[K],
  ) {
    setDraft((currentDraft) => ({
      ...currentDraft,
      [key]: value,
    }));
  }

  function updateField(
    id: string,
    updater: (field: DraftField, fields: DraftField[]) => DraftField,
  ) {
    setDraft((currentDraft) => ({
      ...currentDraft,
      fields: currentDraft.fields.map((field) =>
        field.id === id ? updater(field, currentDraft.fields) : field,
      ),
    }));
  }

  function updateFieldLabel(id: string, label: string) {
    updateField(id, (field, fields) => {
      const otherKeys = fields
        .filter((currentField) => currentField.id !== id)
        .map((currentField) => currentField.key);
      const isSavedField = Boolean(
        editingEvent?.template.fields.some(
          (templateField) => templateField.id === id,
        ),
      );
      const nextKey = isSavedField
        ? field.key
        : dedupeFieldKey(normalizeFieldKey(label), otherKeys);

      return {
        ...field,
        label,
        key: nextKey,
      };
    });
  }

  function addField() {
    setDraft((currentDraft) => ({
      ...currentDraft,
      fields: reorderFields([
        ...currentDraft.fields,
        createBlankField(currentDraft.fields.map((field) => field.key)),
      ]),
    }));
    setStatus({ tone: "info", text: "Field added." });
  }

  function replaceSavedEvent(nextEvent: CrowdLogEvent) {
    setSavedEvents((currentEvents) =>
      currentEvents.map((event) =>
        event.id === nextEvent.id ? nextEvent : event,
      ),
    );

    setReviewEvent((currentEvent) =>
      currentEvent?.id === nextEvent.id ? nextEvent : currentEvent,
    );
  }

  function removeField(id: string) {
    setDraft((currentDraft) => ({
      ...currentDraft,
      fields: reorderFields(
        currentDraft.fields.filter((field) => field.id !== id),
      ),
    }));
  }

  function moveField(id: string, direction: -1 | 1) {
    setDraft((currentDraft) => {
      const index = currentDraft.fields.findIndex((field) => field.id === id);
      const nextIndex = index + direction;

      if (index < 0 || nextIndex < 0 || nextIndex >= currentDraft.fields.length) {
        return currentDraft;
      }

      const fields = [...currentDraft.fields];
      const [field] = fields.splice(index, 1);
      fields.splice(nextIndex, 0, field);

      return {
        ...currentDraft,
        fields: reorderFields(fields),
      };
    });
  }

  async function saveEventTemplate() {
    if (!currentUser) {
      setStatus({ tone: "error", text: "Sign in before saving an event." });
      return;
    }

    const title = draft.title.trim();
    const templateName = draft.templateName.trim();
    const fields = templateFields;

    if (!title) {
      setStatus({ tone: "error", text: "Event title is required." });
      return;
    }

    if (!templateName) {
      setStatus({ tone: "error", text: "Template name is required." });
      return;
    }

    if (isEditingExistingEvent && !editingEvent) {
      setStatus({
        tone: "error",
        text: "This saved event is no longer available. Reset the draft before saving a new event.",
      });
      return;
    }

    if (isEditingExistingEvent && editingEvent && !canSaveDraft) {
      setStatus({
        tone: "error",
        text: "Only event owners can save changes to this event.",
      });
      return;
    }

    const fieldPayload = fields.map((field) => ({
      id: field.id,
      label: field.label,
      key: field.key,
      type: field.type,
      required: field.required,
      sortOrder: field.sortOrder,
      aliases: field.aliases,
      options: field.options,
    }));

    const createPayload: CreateEventPayload = {
      title,
      description: draft.description.trim(),
      eventDate: draft.eventDate || undefined,
      templateName,
      fields: fieldPayload.map((field) => ({
        label: field.label,
        key: field.key,
        type: field.type,
        required: field.required,
        sortOrder: field.sortOrder,
        aliases: field.aliases,
        options: field.options,
      })),
    };
    const updatePayload: UpdateEventPayload = {
      title,
      description: draft.description.trim(),
      eventDate: draft.eventDate || null,
      templateName,
      fields: fieldPayload.map((field) => ({
        label: field.label,
        id: field.id,
        key: field.key,
        type: field.type,
        required: field.required,
        sortOrder: field.sortOrder,
        aliases: field.aliases,
        options: field.options,
      })),
    };

    setIsSaving(true);
    setStatus({
      tone: "info",
      text: isEditingExistingEvent ? "Saving event changes." : "Saving event.",
    });

    try {
      const event =
        isEditingExistingEvent && editingEvent
          ? await updateEvent(editingEvent.id, updatePayload)
          : await createEvent(createPayload);

      if (isEditingExistingEvent) {
        replaceSavedEvent(event);
      } else {
        setSavedEvents((currentEvents) => [event, ...currentEvents]);
      }

      setDraft(eventToDraft(event));
      setEditingEventId(event.id);
      setStatus({
        tone: "success",
        text: isEditingExistingEvent
          ? "Event template changes saved."
          : "Event template saved to Supabase.",
      });
      setFieldSuggestions([]);
      await selectReviewEvent(event);
    } catch (error) {
      setStatus({
        tone: "error",
        text: `Could not save the event. ${getErrorMessage(error)}`,
      });
    } finally {
      setIsSaving(false);
    }
  }

  function resetDraft() {
    setDraft({
      ...starterDraft,
      fields: starterDraft.fields.map((field) => ({ ...field })),
    });
    setEditingEventId(null);
    setStatus({ tone: "info", text: "Draft cleared." });
  }

  function loadSavedEvent(event: CrowdLogEvent) {
    setDraft(eventToDraft(event));
    setEditingEventId(event.id);
    setStatus({
      tone: "info",
      text: canManageEvent(event, currentUser)
        ? "Saved event loaded for editing."
        : "Saved event loaded for viewing. Only owners can save changes.",
    });
  }

  async function refreshRecordAnalytics(eventId = reviewEvent?.id) {
    if (!eventId) {
      setRecordAnalytics(null);
      return;
    }

    try {
      setRecordAnalytics(await getEventRecordAnalytics(eventId));
    } catch {
      setRecordAnalytics(null);
    }
  }

  async function selectReviewEvent(event: CrowdLogEvent) {
    setReviewEvent(event);
    setIsLoadingRecords(true);
    setIsLoadingDocuments(true);
    setFieldSuggestions([]);
    setReviewStatus({ tone: "info", text: "Loading documents and records." });

    try {
      const [nextDocuments, nextRecords, nextAnalytics] = await Promise.all([
        listDocuments(event.id),
        listRecords(event.id),
        getEventRecordAnalytics(event.id),
      ]);
      setDocuments(nextDocuments);
      setSelectedDocumentId(nextDocuments[0]?.id ?? "");
      setRecords(nextRecords);
      setRecordAnalytics(nextAnalytics);
      setReviewStatus(
        nextRecords.length
          ? { tone: "success", text: "Review records loaded." }
          : { tone: "info", text: "No extracted records for this event yet." },
      );
    } catch {
      setDocuments([]);
      setSelectedDocumentId("");
      setRecords([]);
      setRecordAnalytics(null);
      setFieldSuggestions([]);
      setReviewStatus({
        tone: "error",
        text: "Could not load documents and records for review.",
      });
    } finally {
      setIsLoadingRecords(false);
      setIsLoadingDocuments(false);
    }
  }

  async function deleteSavedEvent(event: CrowdLogEvent) {
    if (!canManageEvent(event, currentUser)) {
      setStatus({ tone: "error", text: "Only event owners can delete events." });
      return;
    }

    const shouldDelete = window.confirm(
      `Delete "${event.title}" and its extracted records?`,
    );

    if (!shouldDelete) {
      return;
    }

    setDeletingEventIds((currentIds) => [...currentIds, event.id]);

    try {
      await deleteEvent(event.id);
      setSavedEvents((currentEvents) =>
        currentEvents.filter((currentEvent) => currentEvent.id !== event.id),
      );

      if (reviewEvent?.id === event.id) {
        setReviewEvent(null);
        setDocuments([]);
        setSelectedDocumentId("");
        setRecords([]);
        setRecordAnalytics(null);
        setFieldSuggestions([]);
        setReviewStatus({ tone: "info", text: "Deleted event removed." });
      }

      if (editingEventId === event.id) {
        setEditingEventId(null);
      }

      setStatus({ tone: "success", text: "Saved event deleted." });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `Could not delete the event. ${getErrorMessage(error)}`,
      });
    } finally {
      setDeletingEventIds((currentIds) =>
        currentIds.filter((eventId) => eventId !== event.id),
      );
    }
  }

  async function addReviewer() {
    if (!reviewEvent || !canManageReviewEvent) {
      setReviewStatus({
        tone: "error",
        text: "Only event owners can add reviewers.",
      });
      return;
    }

    const email = memberDraft.email.trim();
    const name = memberDraft.name.trim();

    if (!email) {
      setReviewStatus({ tone: "error", text: "Reviewer email is required." });
      return;
    }

    if (!isValidEmailAddress(email)) {
      setReviewStatus({ tone: "error", text: "Enter a valid reviewer email." });
      return;
    }

    setIsAddingReviewer(true);
    setReviewStatus({ tone: "info", text: "Adding reviewer." });

    try {
      const nextEvent = await addEventReviewer(reviewEvent.id, {
        email,
        name: name || undefined,
      });

      replaceSavedEvent(nextEvent);
      setMemberDraft({ email: "", name: "" });
      setReviewStatus({
        tone: "success",
        text: "Reviewer added and invitation queued.",
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not add reviewer. ${getErrorMessage(error)}`,
      });
    } finally {
      setIsAddingReviewer(false);
    }
  }

  async function removeReviewer(member: EventMember) {
    if (!reviewEvent || !canManageReviewEvent) {
      setReviewStatus({
        tone: "error",
        text: "Only event owners can remove reviewers.",
      });
      return;
    }

    const shouldRemove = window.confirm(`Remove ${member.email} from this event?`);

    if (!shouldRemove) {
      return;
    }

    setRemovingMemberIds((currentIds) => [...currentIds, member.id]);

    try {
      const nextEvent = await removeEventMember(reviewEvent.id, member.id);
      replaceSavedEvent(nextEvent);
      setReviewStatus({ tone: "success", text: "Reviewer removed." });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not remove reviewer. ${getErrorMessage(error)}`,
      });
    } finally {
      setRemovingMemberIds((currentIds) =>
        currentIds.filter((memberId) => memberId !== member.id),
      );
    }
  }

  async function changeMemberRole(
    member: EventMember,
    nextRole: EventMemberRole,
  ) {
    if (!reviewEvent || !canManageReviewEvent) {
      setReviewStatus({
        tone: "error",
        text: "Only event owners can change member roles.",
      });
      return;
    }

    if (member.role === nextRole) {
      return;
    }

    const ownerCount = reviewEvent.members.filter(
      (eventMember) => eventMember.role === "owner",
    ).length;

    if (member.role === "owner" && nextRole === "reviewer" && ownerCount <= 1) {
      setReviewStatus({
        tone: "error",
        text: "Add another owner before changing this owner to reviewer.",
      });
      return;
    }

    const targetName = member.name || member.email;
    const isCurrentUser = member.userId === currentUser?.id;
    const confirmText =
      nextRole === "owner"
        ? `Make ${targetName} an owner of this event?`
        : isCurrentUser
          ? "Change your role to reviewer? You will lose owner controls for this event."
          : `Change ${targetName} to reviewer?`;

    if (!window.confirm(confirmText)) {
      return;
    }

    setUpdatingMemberIds((currentIds) => [...currentIds, member.id]);
    setReviewStatus({ tone: "info", text: "Updating member role." });

    try {
      const nextEvent = await updateEventMember(reviewEvent.id, member.id, {
        role: nextRole,
      });
      replaceSavedEvent(nextEvent);
      setReviewStatus({
        tone: "success",
        text:
          nextRole === "owner"
            ? "Member promoted to owner."
            : "Member changed to reviewer.",
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not update member role. ${getErrorMessage(error)}`,
      });
    } finally {
      setUpdatingMemberIds((currentIds) =>
        currentIds.filter((memberId) => memberId !== member.id),
      );
    }
  }

  async function uploadReviewDocument(file: File) {
    if (!reviewEvent) {
      setReviewStatus({ tone: "error", text: "Select a saved event first." });
      return;
    }

    setIsUploadingDocument(true);
    setReviewStatus({ tone: "info", text: "Uploading attendance sheet." });

    try {
      const document = await uploadAttendanceDocument(reviewEvent.id, file);
      setDocuments((currentDocuments) => [document, ...currentDocuments]);
      setSelectedDocumentId(document.id);
      await refreshRecordAnalytics(reviewEvent.id);
      setReviewStatus({ tone: "success", text: "Attendance sheet uploaded." });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not upload this attendance sheet. ${getErrorMessage(error)}`,
      });
    } finally {
      setIsUploadingDocument(false);
    }
  }

  async function replaceReviewDocument(file: File) {
    if (!selectedDocumentId) {
      setReviewStatus({ tone: "error", text: "Select a file to replace." });
      return;
    }

    setReplacingDocumentId(selectedDocumentId);
    setReviewStatus({ tone: "info", text: "Replacing attendance sheet." });

    try {
      const document = await replaceAttendanceDocument(selectedDocumentId, file);

      setDocuments((currentDocuments) =>
        currentDocuments.map((currentDocument) =>
          currentDocument.id === document.id ? document : currentDocument,
        ),
      );
      setRecords((currentRecords) =>
        currentRecords.filter((record) => record.documentId !== document.id),
      );
      setFieldSuggestions([]);
      setSelectedDocumentId(document.id);
      await refreshRecordAnalytics(document.eventId);
      setReviewStatus({
        tone: "success",
        text: "Attendance sheet replaced. Run extraction again when ready.",
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not replace this attendance sheet. ${getErrorMessage(error)}`,
      });
    } finally {
      setReplacingDocumentId(null);
    }
  }

  async function deleteReviewDocument(document: AttendanceDocumentSummary) {
    const shouldDelete = window.confirm(
      `Delete ${document.fileName} and its extracted rows?`,
    );

    if (!shouldDelete) {
      return;
    }

    setDeletingDocumentIds((currentIds) => [...currentIds, document.id]);
    setReviewStatus({ tone: "info", text: "Deleting attendance sheet." });

    try {
      await deleteAttendanceDocument(document.id);

      const nextDocuments = documents.filter(
        (currentDocument) => currentDocument.id !== document.id,
      );

      setDocuments(nextDocuments);
      setSelectedDocumentId((currentDocumentId) =>
        currentDocumentId === document.id
          ? nextDocuments[0]?.id ?? ""
          : currentDocumentId,
      );
      setRecords((currentRecords) =>
        currentRecords.filter((record) => record.documentId !== document.id),
      );
      setFieldSuggestions([]);
      await refreshRecordAnalytics(document.eventId);
      setReviewStatus({
        tone: "success",
        text: "Attendance sheet deleted.",
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not delete this attendance sheet. ${getErrorMessage(error)}`,
      });
    } finally {
      setDeletingDocumentIds((currentIds) =>
        currentIds.filter((documentId) => documentId !== document.id),
      );
    }
  }

  async function runMockExtraction(options?: DocumentExtractionOptions) {
    if (!reviewEvent) {
      setReviewStatus({ tone: "error", text: "Select a saved event first." });
      return;
    }

    const isExtractingSelectedDocument = Boolean(selectedDocumentId);
    const extractionOptions = {
      rowCount: 50,
      ...options,
    };

    setIsMockExtracting(true);
    setReviewStatus({
      tone: "info",
      text: isExtractingSelectedDocument
        ? "Extracting selected file."
        : "Generating mock rows.",
    });

    try {
      let result = selectedDocumentId
        ? await extractDocument(selectedDocumentId, extractionOptions)
        : await mockExtractRecords(reviewEvent.id, 4);
      const addedFieldCount =
        isExtractingSelectedDocument && canManageReviewEvent
          ? await addSuggestedFieldsToTemplate(result.suggestedFields ?? [])
          : 0;

      if (selectedDocumentId && addedFieldCount > 0) {
        setReviewStatus({
          tone: "info",
          text: `Added ${addedFieldCount} discovered ${
            addedFieldCount === 1 ? "column" : "columns"
          }. Re-reading the file.`,
        });
        result = await extractDocument(selectedDocumentId, extractionOptions);
      }

      setFieldSuggestions(result.suggestedFields ?? []);
      applyExtractionResult(result);
      await refreshRecordAnalytics(reviewEvent.id);
      setReviewStatus({
        tone: "success",
        text: isExtractingSelectedDocument
          ? `Extracted ${result.records.length} rows for review${
              addedFieldCount > 0
                ? ` and added ${addedFieldCount} discovered ${
                    addedFieldCount === 1 ? "column" : "columns"
                  }.`
                : "."
            }`
          : `Generated ${result.records.length} mock rows for review.`,
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: isExtractingSelectedDocument
          ? `Could not extract selected file. ${getErrorMessage(error)}`
          : `Could not create mock extracted rows. ${getErrorMessage(error)}`,
      });
    } finally {
      setIsMockExtracting(false);
    }
  }

  function applyExtractionResult(result: MockExtractionResult) {
    setRecords((currentRecords) => [
      ...result.records,
      ...currentRecords.filter(
        (record) => record.documentId !== result.document.id,
      ),
    ]);
    setDocuments((currentDocuments) => {
      const hasDocument = currentDocuments.some(
        (document) => document.id === result.document.id,
      );

      if (hasDocument) {
        return currentDocuments.map((document) =>
          document.id === result.document.id ? result.document : document,
        );
      }

      return [result.document, ...currentDocuments];
    });
    setSelectedDocumentId(result.document.id);
  }

  async function addSuggestedFieldsToTemplate(
    suggestions: OcrFieldSuggestion[],
  ) {
    if (!reviewEvent || suggestions.length === 0) {
      return 0;
    }

    const seenKeys = new Set(
      reviewEvent.template.fields.map((field) => field.key),
    );
    const newSuggestions = suggestions.filter((suggestion) => {
      if (seenKeys.has(suggestion.key)) {
        return false;
      }

      seenKeys.add(suggestion.key);
      return true;
    });

    if (newSuggestions.length === 0) {
      return 0;
    }

    const addingKeys = newSuggestions.map((suggestion) => suggestion.key);

    setAddingFieldKeys((currentKeys) =>
      Array.from(new Set([...currentKeys, ...addingKeys])),
    );

    try {
      let nextEvent = reviewEvent;

      for (const suggestion of newSuggestions) {
        const field = await createTemplateField(nextEvent.template.id, {
          label: suggestion.label,
          key: suggestion.key,
          type: suggestion.type,
          required: false,
          sortOrder: nextEvent.template.fields.length + 1,
          aliases: suggestion.aliases,
          options: suggestion.options,
        });

        nextEvent = addFieldToEvent(nextEvent, field);
      }

      setReviewEvent(nextEvent);
      setSavedEvents((currentEvents) =>
        currentEvents.map((event) =>
          event.id === nextEvent.id ? nextEvent : event,
        ),
      );
      if (editingEventId === nextEvent.id) {
        setDraft((currentDraft) =>
          mergeTemplateFieldsIntoDraft(currentDraft, nextEvent.template.fields),
        );
      }
      setFieldSuggestions((currentSuggestions) =>
        currentSuggestions.filter(
          (currentSuggestion) => !addingKeys.includes(currentSuggestion.key),
        ),
      );

      return newSuggestions.length;
    } finally {
      setAddingFieldKeys((currentKeys) =>
        currentKeys.filter((key) => !addingKeys.includes(key)),
      );
    }
  }

  function exportEventRecordsExcel() {
    if (!reviewEvent) {
      setReviewStatus({ tone: "error", text: "Select a saved event first." });
      return;
    }

    setIsExportingExcel(true);
    setReviewStatus({ tone: "info", text: "Preparing Excel export." });

    try {
      const blob = createDataOnlyXlsxBlob(reviewEvent.template.fields, records);
      const fileName = `${toFileSlug(reviewEvent.title)}-attendance.xlsx`;

      downloadBlob(fileName, blob);
      setReviewStatus({
        tone: "success",
        text: "Excel export downloaded.",
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not export Excel file. ${getErrorMessage(error)}`,
      });
    } finally {
      setIsExportingExcel(false);
    }
  }

  async function addSuggestedField(suggestion: OcrFieldSuggestion) {
    if (!reviewEvent) {
      return;
    }

    if (!canManageReviewEvent) {
      setReviewStatus({
        tone: "error",
        text: "Only event owners can add suggested fields.",
      });
      return;
    }

    setAddingFieldKeys((currentKeys) => [...currentKeys, suggestion.key]);

    try {
      const field = await createTemplateField(reviewEvent.template.id, {
        label: suggestion.label,
        key: suggestion.key,
        type: suggestion.type,
        required: false,
        sortOrder: reviewEvent.template.fields.length + 1,
        aliases: suggestion.aliases,
        options: suggestion.options,
      });
      const nextEvent = addFieldToEvent(reviewEvent, field);

      setReviewEvent(nextEvent);
      setSavedEvents((currentEvents) =>
        currentEvents.map((event) =>
          event.id === nextEvent.id ? nextEvent : event,
        ),
      );
      if (editingEventId === nextEvent.id) {
        setDraft((currentDraft) =>
          mergeTemplateFieldsIntoDraft(currentDraft, nextEvent.template.fields),
        );
      }
      setFieldSuggestions((currentSuggestions) =>
        currentSuggestions.filter(
          (currentSuggestion) => currentSuggestion.key !== suggestion.key,
        ),
      );

      if (!selectedDocumentId) {
        await refreshRecordAnalytics(reviewEvent.id);
        setReviewStatus({
          tone: "success",
          text: `${field.label} added to the template.`,
        });
        return;
      }

      const result = await extractDocument(selectedDocumentId, { rowCount: 50 });
      setRecords((currentRecords) => [
        ...result.records,
        ...currentRecords.filter(
          (record) => record.documentId !== result.document.id,
        ),
      ]);
      setDocuments((currentDocuments) =>
        currentDocuments.map((document) =>
          document.id === result.document.id ? result.document : document,
        ),
      );
      setFieldSuggestions(result.suggestedFields ?? []);
      await refreshRecordAnalytics(reviewEvent.id);
      setReviewStatus({
        tone: "success",
        text: `${field.label} added and the selected file was re-extracted.`,
      });
    } catch (error) {
      setReviewStatus({
        tone: "error",
        text: `Could not add suggested field. ${getErrorMessage(error)}`,
      });
    } finally {
      setAddingFieldKeys((currentKeys) =>
        currentKeys.filter((key) => key !== suggestion.key),
      );
    }
  }

  function updateRecordCell(
    recordId: string,
    fieldKey: string,
    value: RecordCellValue,
  ) {
    setRecords((currentRecords) =>
      currentRecords.map((record) =>
        record.id === recordId
          ? {
              ...record,
              status:
                record.status === "approved" || record.status === "rejected"
                  ? "needs_review"
                  : record.status,
              data: {
                ...record.data,
                [fieldKey]: value,
              },
              values: record.values.map((recordValue) =>
                recordValue.fieldKey === fieldKey
                  ? {
                      ...recordValue,
                      rawValue: valueToString(value),
                      normalizedValue: valueToString(value),
                      confidence: 1,
                      validationIssues: [],
                    }
                  : recordValue,
              ),
            }
          : record,
      ),
    );
  }

  function setRecordBusy(recordId: string, isBusy: boolean) {
    setBusyRecordIds((currentIds) =>
      isBusy
        ? Array.from(new Set([...currentIds, recordId]))
        : currentIds.filter((currentId) => currentId !== recordId),
    );
  }

  function replaceRecord(updatedRecord: AttendanceRecord) {
    setRecords((currentRecords) =>
      currentRecords.map((record) =>
        record.id === updatedRecord.id ? updatedRecord : record,
      ),
    );
  }

  async function saveRecord(record: AttendanceRecord) {
    setRecordBusy(record.id, true);

    try {
      const updatedRecord = await updateAttendanceRecord(record.id, {
        data: record.data,
        status: record.status,
      });
      replaceRecord(updatedRecord);
      await refreshRecordAnalytics(record.eventId);
      setReviewStatus({ tone: "success", text: "Row saved." });
    } catch {
      setReviewStatus({ tone: "error", text: "Could not save row changes." });
    } finally {
      setRecordBusy(record.id, false);
    }
  }

  async function approveRecordRow(record: AttendanceRecord) {
    setRecordBusy(record.id, true);

    try {
      await updateAttendanceRecord(record.id, { data: record.data });
      const updatedRecord = await approveAttendanceRecord(record.id);
      replaceRecord(updatedRecord);
      await refreshRecordAnalytics(record.eventId);
      setReviewStatus({ tone: "success", text: "Row approved." });
    } catch {
      setReviewStatus({ tone: "error", text: "Could not approve row." });
    } finally {
      setRecordBusy(record.id, false);
    }
  }

  async function rejectRecordRow(record: AttendanceRecord) {
    setRecordBusy(record.id, true);

    try {
      const updatedRecord = await rejectAttendanceRecord(record.id);
      replaceRecord(updatedRecord);
      await refreshRecordAnalytics(record.eventId);
      setReviewStatus({ tone: "success", text: "Row rejected." });
    } catch {
      setReviewStatus({ tone: "error", text: "Could not reject row." });
    } finally {
      setRecordBusy(record.id, false);
    }
  }

  if (!hasHydrated) {
    return (
      <div
        className="app-shell flex min-h-screen items-center justify-center px-4 text-[#2f241b]"
        aria-busy="true"
      >
        <div className="glass-panel rounded-lg px-5 py-4 text-sm font-medium text-[#667265]">
          Loading CrowdLog...
        </div>
      </div>
    );
  }

  const invitedEmail = requestedInviteEmail();
  const signedInAsDifferentInviteUser = Boolean(
    invitedEmail &&
      currentUser &&
      currentUser.email.trim().toLowerCase() !== invitedEmail,
  );

  if (invitedEmail && (!currentUser || signedInAsDifferentInviteUser)) {
    return (
      <div className="app-shell flex min-h-screen items-center justify-center px-4 py-8 text-[#1f2d28]">
        <section className="glass-panel w-full max-w-lg overflow-hidden rounded-xl">
          <div className="panel-head px-5 py-5 sm:px-7">
            <p className="text-sm font-bold uppercase tracking-wide text-[#246c5a]">
              CrowdLog reviewer invitation
            </p>
            <h1 className="mt-2 text-xl font-semibold text-[#1f2d28]">
              Sign in to review this event
            </h1>
            <p className="mt-2 text-sm leading-6 text-[#68776f]">
              This invitation is for <strong className="break-all text-[#33433b]">{invitedEmail}</strong>. Sign in with that email address to open the event with reviewer access.
            </p>
          </div>
          <div className="grid gap-3 px-5 py-5 sm:px-7">
            {signedInAsDifferentInviteUser ? (
              <>
                <p className="rounded-lg border border-[#eadcae] bg-[#fff9e8] px-3 py-2.5 text-sm leading-5 text-[#725b16]">
                  You’re currently signed in as {currentUser?.email}. Sign out first, then sign in with the invited address.
                </p>
                <button
                  type="button"
                  onClick={signOut}
                  disabled={isSigningIn}
                  className="action-primary h-10 rounded-md px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isSigningIn ? "Signing out..." : "Sign out and continue"}
                </button>
              </>
            ) : (
              <>
                <p className="text-sm leading-5 text-[#68776f]">
                  Sign in to your CrowdLog account, or create one using the invited email address.
                </p>
                <div className="flex justify-start">
                  <AuthPanel
                    currentUser={null}
                    authDraft={authDraft}
                    authStatus={authStatus}
                    isLoadingSession={isLoadingSession}
                    isSigningIn={isSigningIn}
                    onAuthDraftChange={setAuthDraft}
                    onAuthStatusReset={() => setAuthStatus(null)}
                    onRequestOtp={requestAuthOtp}
                    onSignIn={signIn}
                    onVerifyOtp={verifyAuthOtp}
                    onSignOut={signOut}
                  />
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="app-shell min-h-screen text-[#1f2d28] lg:flex lg:h-screen lg:flex-col lg:overflow-hidden">
      <header className="sticky top-0 z-30 shrink-0 border-b border-[#e3e9e5] bg-white/95 shadow-sm backdrop-blur-xl">
        <div className="mx-auto flex w-full max-w-[1480px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 sm:px-6 sm:py-3 lg:px-8">
          <div className="motion-rise flex min-w-0 items-center gap-2.5 sm:gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#246c5a] text-xs font-bold tracking-wide text-white sm:h-10 sm:w-10">
              CL
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-semibold tracking-tight text-[#1f2d28] sm:hidden">
                CrowdLog
              </h1>
              <div className="hidden sm:block">
                <p className="text-base font-semibold uppercase tracking-tight text-[#5d746a]">
                  CrowdLog
                </p>
                <h1 className="mt-0.5 text-xs font-semibold tracking-[0.1px] text-[#1f2d28] sm:text-xl">
                  Attendance management
                </h1>
              </div>
            </div>
          </div>
          <div className="motion-rise-delay-1 ml-auto flex shrink-0 items-center justify-end gap-2">
            <div className="flex items-center gap-2">
              <p className="hidden text-sm text-[#68776f] xl:block">
                Create events, capture attendance, review records.
              </p>
              <button
                type="button"
                aria-label="Open website help"
                title="Open website help"
                onClick={() => setIsHelpOpen(true)}
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-[#dce5df] bg-white text-sm font-semibold text-[#52685e] hover:border-[#b8c9bf] hover:bg-[#f7faf8]"
              >
                ?
              </button>
            </div>
            <AuthPanel
              currentUser={currentUser}
              authDraft={authDraft}
              authStatus={authStatus}
              isLoadingSession={isLoadingSession}
              isSigningIn={isSigningIn}
              onAuthDraftChange={setAuthDraft}
              onAuthStatusReset={() => setAuthStatus(null)}
              onRequestOtp={requestAuthOtp}
              onSignIn={signIn}
              onVerifyOtp={verifyAuthOtp}
              onSignOut={signOut}
            />
          </div>
        </div>
      </header>

      {isHelpOpen ? (
        <WebsiteHelpDialog
          hasReviewEvent={Boolean(reviewEvent)}
          onClose={() => setIsHelpOpen(false)}
        />
      ) : null}

      <main className="mx-auto grid w-full max-w-[1480px] gap-3 px-3 py-3 sm:gap-5 sm:px-6 sm:py-5 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-5 lg:overflow-hidden lg:px-8 xl:grid-cols-[minmax(0,1fr)_340px]">
        <nav
          aria-label="Workspace sections"
          className="grid grid-cols-3 gap-2 lg:hidden"
        >
          {[
            { href: "#portfolio-template-builder", label: "Set up" },
            { href: "#portfolio-saved-events", label: "Saved events" },
            { href: "#portfolio-review-workspace", label: "Review" },
          ].map((item) => (
            <a
              key={item.href}
              href={item.href}
              className="flex h-11 items-center justify-center whitespace-nowrap rounded-lg border border-[#dce5df] bg-white px-2 text-xs font-semibold text-[#52685e] shadow-sm hover:bg-[#f7faf8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2d7160]"
            >
              {item.label}
            </a>
          ))}
        </nav>
        <section
          id="portfolio-template-builder"
          className="scroll-mt-28 space-y-4 lg:scroll-mt-5 lg:min-h-0 lg:space-y-5 lg:overflow-y-auto lg:pr-2 lg:pb-6"
        >
          <div className="glass-panel motion-rise overflow-hidden rounded-xl">
            <div className="panel-head flex items-center gap-3 px-3 py-3 sm:px-5 sm:py-4">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[#eaf4ef] text-xs font-bold text-[#28644f]">
                01
              </span>
              <div>
                <h2 className="text-base font-semibold text-[#1f2d28]">
                  Event details
                </h2>
                <p className="mt-0.5 text-sm text-[#68776f]">
                  Set up the event you’re collecting attendance for.
                </p>
              </div>
            </div>
            <div className="grid gap-3 px-3 py-3 sm:grid-cols-2 sm:gap-4 sm:px-5 sm:py-4">
              <label className="grid gap-1.5 text-sm font-medium text-[#334033]">
                Event title
                <input
                  value={draft.title}
                  onChange={(event) => updateDraft("title", event.target.value)}
                  className="h-10 rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium text-[#334033]">
                Event date
                <input
                  type="date"
                  value={draft.eventDate}
                  onChange={(event) =>
                    updateDraft("eventDate", event.target.value)
                  }
                  className="h-10 rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium text-[#334033] sm:col-span-2">
                Description
                <textarea
                  value={draft.description}
                  onChange={(event) =>
                    updateDraft("description", event.target.value)
                  }
                  rows={2}
                  className="min-h-[4.5rem] resize-y rounded-md border border-[#cbd5c8] bg-white px-3 py-2 text-sm font-normal outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa] sm:min-h-20"
                />
              </label>
            </div>
          </div>

          <div className="glass-panel motion-rise-delay-1 overflow-hidden rounded-xl">
            <div className="panel-head flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5 sm:py-4">
              <div className="flex items-center gap-3">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[#eaf4ef] text-xs font-bold text-[#28644f]">
                  02
                </span>
                <div>
                  <h2 className="text-base font-semibold text-[#1f2d28]">
                    Attendance template
                  </h2>
                  <p className="mt-0.5 text-sm text-[#68776f]">
                    Choose the information each attendee should provide.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {draft.fields.length > 0 ? (
                  <span className="rounded-full bg-[#f1f5f2] px-2.5 py-1 text-xs font-semibold text-[#52685e]">
                    {draft.fields.length} fields
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={addField}
                  className="action-primary h-10 rounded-lg px-3.5 text-sm font-semibold text-white focus:outline-none focus:ring-2 focus:ring-[#fed7aa]"
                >
                  + Add field
                </button>
              </div>
            </div>

            <div className="px-4 py-4 sm:px-5">
              <label className="mb-4 grid gap-1.5 text-sm font-medium text-[#334033]">
                Template name
                <input
                  value={draft.templateName}
                  onChange={(event) =>
                    updateDraft("templateName", event.target.value)
                  }
                  className="h-10 rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                />
              </label>

              <div className="space-y-3">
                {draft.fields.length === 0 ? (
                  <div className="soft-card rounded-lg p-5 text-sm text-[#6f6359]">
                    <p className="font-semibold text-[#2f241b]">
                      No attendance fields yet.
                    </p>
                    <p className="mt-1">
                      You can save this event without fields. When you extract a
                      sheet, its detected columns will be added to the template
                      automatically. Add fields here only if you want to define
                      them yourself.
                    </p>
                    <button
                      type="button"
                      onClick={addField}
                      className="action-primary mt-4 h-10 rounded-md px-3.5 text-sm font-semibold text-white"
                    >
                      Add first field
                    </button>
                  </div>
                ) : (
                  draft.fields.map((field, index) => (
                    <article
                      key={field.id}
                      className="field-card overflow-hidden rounded-xl border"
                    >
                      <div className="flex items-center gap-3 border-b border-[#dce8e4] bg-white/50 px-3 py-2.5 sm:px-4">
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="inline-flex h-9 min-w-9 items-center justify-center rounded-lg bg-[#eaf4ef] px-2 text-sm font-bold text-[#28644f]">
                            {index + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-[#2f241b]">
                              {field.label || `Field ${index + 1}`}
                            </p>
                          </div>
                        </div>

                      </div>

                      <div className="grid grid-cols-2 gap-3 px-3 py-3 sm:px-4 xl:grid-cols-[minmax(220px,1fr)_150px_150px_minmax(220px,1fr)]">
                        <label className="col-span-2 grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-[#667265] xl:col-span-2">
                          Label
                          <input
                            value={field.label}
                            onChange={(event) =>
                              updateFieldLabel(field.id, event.target.value)
                            }
                            className="h-10 w-full rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal normal-case tracking-normal text-[#1f2a22] outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                          />
                        </label>

                        <label className="grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-[#667265]">
                          Type
                          <select
                            value={field.type}
                            onChange={(event) =>
                              updateField(field.id, (currentField) => ({
                                ...currentField,
                                type: event.target.value as FieldType,
                              }))
                            }
                            className="h-10 w-full rounded-md border border-[#cbd5c8] bg-white px-2 text-sm font-normal normal-case tracking-normal text-[#1f2a22] outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                          >
                            {FIELD_TYPES.map((type) => (
                              <option key={type} value={type}>
                                {FIELD_TYPE_LABELS[type]}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="flex h-10 items-center gap-2 self-end rounded-md border border-[#dfe4dc] bg-white px-3 text-sm font-medium text-[#334033]">
                          <input
                            type="checkbox"
                            checked={field.required}
                            onChange={(event) =>
                              updateField(field.id, (currentField) => ({
                                ...currentField,
                                required: event.target.checked,
                              }))
                            }
                            className="h-4 w-4 rounded border-[#aebbac] accent-[#ff6a00]"
                          />
                          Required
                        </label>

                        <label className="col-span-2 grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-[#667265] xl:col-span-2">
                          Aliases
                          <input
                            value={field.aliasesText}
                            onChange={(event) =>
                              updateField(field.id, (currentField) => ({
                                ...currentField,
                                aliasesText: event.target.value,
                              }))
                            }
                            className="h-10 w-full rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal normal-case tracking-normal text-[#1f2a22] outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                          />
                        </label>

                        {fieldUsesOptions(field.type) ? (
                          <label className="col-span-2 grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-[#667265] xl:col-span-2">
                            Options
                            <input
                              value={field.optionsText}
                              onChange={(event) =>
                                updateField(field.id, (currentField) => ({
                                  ...currentField,
                                  optionsText: event.target.value,
                                }))
                              }
                              className="h-10 w-full rounded-md border border-[#cbd5c8] bg-white px-3 text-sm font-normal normal-case tracking-normal text-[#1f2a22] outline-none transition focus:border-[#ff6a00] focus:ring-2 focus:ring-[#fed7aa]"
                            />
                          </label>
                        ) : null}
                      </div>

                      <div className="flex items-center justify-end gap-2 border-t border-[#e8ece5] bg-white/62 px-3 py-3 sm:px-4">
                        <button
                          type="button"
                          onClick={() => moveField(field.id, -1)}
                          disabled={index === 0}
                          aria-label={`Move field ${index + 1} up`}
                          title="Move up"
                          className="grid h-10 w-10 place-items-center rounded-lg border border-[#dce5df] text-sm font-semibold text-[#52685e] transition hover:bg-[#f3f7f4] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          onClick={() => moveField(field.id, 1)}
                          disabled={index === draft.fields.length - 1}
                          aria-label={`Move field ${index + 1} down`}
                          title="Move down"
                          className="grid h-10 w-10 place-items-center rounded-lg border border-[#dce5df] text-sm font-semibold text-[#52685e] transition hover:bg-[#f3f7f4] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => removeField(field.id)}
                          className="h-10 rounded-md border border-[#d9b7aa] px-3 text-sm font-medium text-[#8a3d2d] transition hover:bg-[#fff1ed]"
                        >
                          Remove
                        </button>
                      </div>
                    </article>
                  ))
                )}
              </div>

              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-h-6 text-sm">
                  {status ? (
                    <p
                      className={
                        status.tone === "success"
                          ? "font-medium text-[#ff6a00]"
                          : status.tone === "error"
                            ? "font-medium text-[#a33f2f]"
                            : "font-medium text-[#546657]"
                      }
                    >
                      {status.text}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={resetDraft}
                    className="h-10 rounded-md border border-[#cbd5c8] px-3.5 text-sm font-semibold text-[#334033] transition hover:bg-[#f3f5ef]"
                  >
                    {isEditingExistingEvent ? "New draft" : "Reset draft"}
                  </button>
                  <button
                    type="button"
                    onClick={saveEventTemplate}
                    disabled={
                      isSaving ||
                      !currentUser ||
                      isLoadingSession ||
                      !canSaveDraft
                    }
                    className="action-primary h-10 rounded-md px-3.5 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-[#fed7aa]"
                  >
                    {isSaving
                      ? "Saving..."
                      : isEditingExistingEvent
                        ? "Save changes"
                        : "Save event template"}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <ReviewWorkspace
            reviewEvent={reviewEvent}
            currentUser={currentUser}
            canManageEvent={canManageReviewEvent}
            documents={documents}
            selectedDocumentId={selectedDocumentId}
            records={records}
            analytics={recordAnalytics}
            isLoadingDocuments={isLoadingDocuments}
            isUploadingDocument={isUploadingDocument}
            replacingDocumentId={replacingDocumentId}
            deletingDocumentIds={deletingDocumentIds}
            isLoadingRecords={isLoadingRecords}
            isMockExtracting={isMockExtracting}
            isExportingExcel={isExportingExcel}
            busyRecordIds={busyRecordIds}
            memberDraft={memberDraft}
            isAddingReviewer={isAddingReviewer}
            removingMemberIds={removingMemberIds}
            updatingMemberIds={updatingMemberIds}
            fieldSuggestions={fieldSuggestions}
            addingFieldKeys={addingFieldKeys}
            reviewStatus={reviewStatus}
            onMemberDraftChange={setMemberDraft}
            onAddReviewer={addReviewer}
            onRemoveReviewer={removeReviewer}
            onChangeMemberRole={changeMemberRole}
            onSelectDocument={setSelectedDocumentId}
            onUploadDocument={uploadReviewDocument}
            onReplaceDocument={replaceReviewDocument}
            onDeleteDocument={deleteReviewDocument}
            onMockExtract={runMockExtraction}
            onExportExcel={exportEventRecordsExcel}
            onAddSuggestedField={addSuggestedField}
            onCellChange={updateRecordCell}
            onSave={saveRecord}
            onApprove={approveRecordRow}
            onReject={rejectRecordRow}
          />
        </section>

        <aside className="space-y-5 lg:min-h-0 lg:overflow-y-auto lg:pl-1 lg:pb-6">
          <section
            id="portfolio-saved-events"
            className="glass-panel-strong motion-rise-delay-2 scroll-mt-28 overflow-hidden rounded-xl lg:scroll-mt-5"
          >
            <div className="panel-head flex items-center justify-between gap-3 px-4 py-4">
              <h2 className="text-base font-semibold text-[#1f2d28]">
                Saved events
              </h2>
              <span className="rounded-full bg-[#eaf4ef] px-2.5 py-1 text-xs font-semibold text-[#28644f]">
                {savedEvents.length}
              </span>
            </div>
            <div className="grid gap-3 px-4 py-4">
              <p className="text-sm leading-5 text-[#68776f]">
                Edit an attendance sheet or open an event to review its records.
              </p>
              {isLoadingEvents ? (
                <p className="text-sm text-[#667265]">
                  Loading saved events...
                </p>
              ) : savedEvents.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#d7e1da] bg-[#f8faf8] px-4 py-5 text-center">
                  <p className="text-sm font-semibold text-[#34463d]">
                    No saved events yet
                  </p>
                  <p className="mt-1 text-sm leading-5 text-[#68776f]">
                    Save your first event to see it here.
                  </p>
                </div>
              ) : (
                savedEvents.map((event) => {
                  const isDeleting = deletingEventIds.includes(event.id);
                  const eventRole = eventRoleForUser(event, currentUser);
                  const isOwner = eventRole === "owner";

                  return (
                    <article
                      key={event.id}
                      className="grid gap-3 rounded-xl border border-[#e1e8e3] bg-white p-3 transition hover:border-[#c8d8ce] hover:shadow-[0_8px_20px_rgba(28,48,39,0.06)]"
                    >
                      <div className="min-w-0">
                        <p className="break-words text-sm font-semibold leading-5 text-[#2f241b]">
                          {event.title}
                        </p>
                        {event.description ? (
                          <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-[#667265]">
                            {event.description}
                          </p>
                        ) : null}
                        <div className="mt-2 flex flex-wrap gap-1.5 text-xs font-semibold text-[#52685e]">
                          <span className="rounded-full bg-[#f1f5f2] px-2.5 py-1">
                            {event.template.fields.length} fields
                          </span>
                          {event.eventDate ? (
                            <span className="rounded-full bg-[#f1f5f2] px-2.5 py-1">
                              {event.eventDate}
                            </span>
                          ) : null}
                          {eventRole ? (
                            <span className="rounded-full bg-[#f1f5f2] px-2.5 py-1">
                              {EVENT_ROLE_LABELS[eventRole]}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => loadSavedEvent(event)}
                          disabled={isDeleting}
                          className="h-11 rounded-lg border border-[#dce5df] px-3 text-sm font-medium text-[#34463d] transition hover:bg-[#f3f7f4] disabled:cursor-not-allowed disabled:opacity-50 sm:h-9"
                        >
                          {isOwner ? "Edit" : "View"}
                        </button>
                        <button
                          type="button"
                          onClick={() => selectReviewEvent(event)}
                          disabled={isDeleting}
                          className="action-primary h-11 rounded-lg px-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 sm:h-9"
                        >
                          Review
                        </button>
                        {eventRole ? (
                          <Link
                            href={`/events/${event.id}/team`}
                            className="inline-flex h-11 items-center justify-center rounded-lg border border-[#dce5df] px-3 text-sm font-semibold text-[#34463d] transition hover:bg-[#f3f7f4] sm:h-9"
                          >
                            Team
                          </Link>
                        ) : null}
                        {isOwner ? (
                          <button
                            type="button"
                            onClick={() => deleteSavedEvent(event)}
                            disabled={isDeleting}
                            className="h-11 rounded-lg border border-[#d9b7aa] px-3 text-sm font-semibold text-[#8a3d2d] transition hover:bg-[#fff1ed] disabled:cursor-not-allowed disabled:opacity-50 sm:h-9"
                          >
                            {isDeleting ? "Deleting" : "Delete"}
                          </button>
                        ) : null}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        </aside>
      </main>
    </div>
  );
}
