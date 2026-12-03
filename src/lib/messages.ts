import type { Action, ExceptionCase, Shipment } from "./types";

/** Customer-facing message templates. Tone adapts to the customer tier. */
export function draftMessage(ex: ExceptionCase, s: Shipment, action: Action, amountUSD?: number): string {
  const first = s.customer.name.split(" ")[0];
  const hi = s.customer.tier === "vip" ? `Dear ${first}, thank you for being one of our most valued customers.` : `Hi ${first},`;
  const ref = `order ${s.id} (tracking ${s.awb})`;
  switch (action) {
    case "NOTIFY_CUSTOMER":
      return `${hi} your ${ref} is running behind schedule. We are tracking it with ${s.carrier} and will update you as soon as it moves. We apologise for the delay.`;
    case "REATTEMPT_DELIVERY":
      return `${hi} the courier could not deliver ${ref}. We have requested a new delivery attempt and you will receive an update shortly. Please ensure someone is available to receive it.`;
    case "REQUEST_ADDRESS_CONFIRMATION":
      return `${hi} the courier could not find the delivery address for ${ref}. Please reply with your full address and a contact number so we can redirect the parcel.`;
    case "ESCALATE_TO_CARRIER":
      return `${hi} we noticed ${ref} has not been scanned for a while. We have opened a trace with ${s.carrier} and will update you within 24 hours.`;
    case "RESHIP":
      return ex.type === "LOST_SUSPECTED"
        ? `${hi} we are very sorry: ${ref} appears to have been lost in transit. We are sending a replacement at no cost and will share the new tracking number.`
        : `${hi} we are very sorry: ${ref} did not reach you in good condition. We are sending a replacement at no cost and will share the new tracking number.`;
    case "REFUND":
      return `${hi} we are sorry about ${ref}. We have issued a refund of $${(amountUSD ?? 0).toFixed(2)} to your original payment method (3-5 business days).`;
    default:
      return `${hi} we are looking into ${ref} and will get back to you shortly.`;
  }
}
