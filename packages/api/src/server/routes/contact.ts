// What: oRPC procedure for public contact submissions with throttle and observability events.
// Used by: packages/api/src/server/router.ts.
import type { SemanticEvent } from "@darkfactory/observability/port";
import type {
  ContactSubmitInput,
  ContactSubmitOutput,
} from "../../contract.ts";
import {
  ContactServiceError,
  type ContactServiceErrorCode,
  createContactService,
} from "../contact-service.ts";
import type { ApiContext } from "../context.ts";
import { api, type ServiceErrorFactories } from "./shared.ts";

const mapContactServiceError = (
  error: unknown,
  errors: ServiceErrorFactories<ContactServiceErrorCode>
): never => {
  if (!(error instanceof ContactServiceError)) throw error;
  throw errors[error.code]({ message: error.message });
};

const emitContactSubmittedEvent = async (
  context: ApiContext,
  input: ContactSubmitInput,
  result: ContactSubmitOutput
): Promise<void> => {
  if (context.semanticEvents === undefined) return;
  try {
    const event: SemanticEvent = {
      eventId: crypto.randomUUID(),
      name: "contact.submitted",
      occurredAt: new Date().toISOString(),
      correlation: {
        ...(context.span?.correlation ?? {}),
        requestId: context.requestId,
        route: "/api/orpc/contact/submit",
        procedure: "contact.submit",
      },
      action: "submit",
      entityType: "contact-request",
      outcome: result.status === "not-delivered" ? "failure" : "success",
      source: "api",
      attributes: {
        sent: result.status === "sent",
        previewed: result.status === "previewed",
        delivered: result.status === "sent",
        honeypot: Boolean(input.website?.trim()),
      },
    };
    await context.semanticEvents.emit(event, {
      ...(context.span === undefined ? {} : { span: context.span }),
      ...(context.waitUntil === undefined
        ? {}
        : { waitUntil: context.waitUntil }),
    });
  } catch {
    // Contact observability is best-effort and never exposes submission fields.
  }
};

const contactSubmit = api.contact.submit.handler(
  async ({ context, input, errors }) => {
    try {
      if (
        context.contactDelivery === undefined ||
        context.contactThrottle === undefined ||
        context.contactThrottleKey === undefined
      ) {
        throw new ContactServiceError("SERVICE_UNAVAILABLE");
      }
      const result = await createContactService({
        delivery: context.contactDelivery,
        throttle: context.contactThrottle,
        throttleKey: context.contactThrottleKey,
      }).submit(input);
      await emitContactSubmittedEvent(context, input, result);
      return result;
    } catch (error) {
      return mapContactServiceError(error, errors);
    }
  }
);

export const contactRoutes = {
  submit: contactSubmit,
};
