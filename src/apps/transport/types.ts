/**
 * Windup Transport API shapes. Pure types (no Worker imports) so the dashboard can import them.
 * This file is the contract between the server (src/apps/transport) and the dashboard
 * (dashboard/src/apps/transport). Change both sides together.
 *
 * Staff endpoints (Google sign-in; read = any staff, write = admin or transport coordinator):
 *   GET    /api/transport/events                         -> { events: TransportEventSummary[] }
 *   GET    /api/transport/events/:id                     -> TransportBoard
 *   PATCH  /api/transport/events/:id                     body EventSettingsPatch -> TransportBoard
 *   POST   /api/transport/events/:id/vehicles            body VehicleInput -> TransportBoard
 *   PATCH  /api/transport/vehicles/:vid                  body Partial<VehicleInput> -> TransportBoard
 *   DELETE /api/transport/vehicles/:vid                  -> TransportBoard   (cancels; riders are told)
 *   POST   /api/transport/vehicles/:vid/approve          -> TransportBoard
 *   POST   /api/transport/vehicles/:vid/chaperones       body ChaperoneInput -> TransportBoard
 *            (no `email` = sign myself up; with `email` = admin assigns someone; any staff may sign themselves up)
 *   DELETE /api/transport/vehicles/:vid/chaperones/:email -> TransportBoard (yourself, or admin/coordinator)
 *   POST   /api/transport/events/:id/assign              body AssignInput -> TransportBoard
 *   POST   /api/transport/events/:id/approve-signup      body { userId, leg } -> TransportBoard
 *   POST   /api/transport/events/:id/parent-link         -> { url: string; board: TransportBoard }  (creates or rotates)
 *   DELETE /api/transport/events/:id/parent-link         -> TransportBoard (revokes)
 *   GET    /api/transport/events/:id/manifest.csv        CSV: vehicle, leg, rider, slip, driver/chaperone, phone
 *   GET    /api/transport/profile                        -> MentorProfile
 *   PUT    /api/transport/profile                        body { phone: string } -> MentorProfile
 *   GET    /api/transport/preview                        -> { items: RulePreviewItem[] } (admin or coordinator; which calendar events each rule catches)
 *   POST   /api/transport/preview                        body { yaml: string } -> PreviewResult (same, for unsaved settings)
 *   POST   /api/transport/events                         body TrackEventInput -> TransportBoard (track a calendar event no rule matched)
 *   GET    /api/transport/vehicles/:vid/rollcall?leg=    -> RollCall   (leg: to | from | day; any staff)
 *   POST   /api/transport/vehicles/:vid/boarding         body BoardingInput -> RollCall (any staff)
 *   PUT    /api/transport/vehicles/:vid/miles            body { miles: number | null } -> TransportBoard
 *   POST   /api/transport/vehicles/:vid/shuttle-riders   body { userId, on } -> TransportBoard (add/remove a student on a daily shuttle)
 *   GET    /api/transport/mileage.csv?from=&to=          CSV: date, event, car, driver, driver kind, miles (staff)
 *
 * Student endpoints (Sign in with Slack; own data only):
 *   GET    /api/transport/my                             -> MyTransport
 *   PUT    /api/transport/my/:eventId/:leg               body MySignupInput -> MyTransport
 *   POST   /api/transport/my/:eventId/offer              body OfferInput -> MyTransport
 *   DELETE /api/transport/my/:eventId/offer/:vid         -> MyTransport
 *   PATCH  /api/transport/my/:eventId/offer/:vid         body OfferPatch -> MyTransport (edit my car; driver changes need approval again)
 *   PUT    /api/transport/my/:eventId/shuttles/:vid      body { on: boolean } -> MyTransport (ride a daily shuttle)
 *   PUT    /api/transport/my/prefs                       body { pickupLocationId: string | null } -> MyTransport
 *
 * Rules shared by every endpoint:
 *   - Choosing any ride (signup, waitlist, shuttle) marks the student "attending" in Windup Attendance
 *     when the event is linked there and they haven't answered yet (never overrides "not attending").
 *   - Waitlisted riders don't take a seat. When a seat frees, the earliest waitlisted rider for that
 *     vehicle and leg is moved in automatically (and DMed, if transport.send_messages is on).
 *   - Students never see other riders' slip status: it comes back as "hidden".
 *
 * Public (no login): GET /p/:token  server-rendered parent page.
 */
import type { TransportMode } from "../../config/schema";

export type { TransportMode };
export type Leg = "to" | "from";
export type VehicleLeg = Leg | "both";
/** shuttle = a daily hotel to venue shuttle for one day of a multi-day event (rule.daily_shuttle). */
export type VehicleKind = "bus" | "car" | "shuttle";
/** Roll call legs: "day" is a shuttle's day. */
export type BoardingLeg = Leg | "day";
export type VehicleStatus = "pending_approval" | "open" | "cancelled";
export type DriverKind = "parent" | "student";
/** Permission slip state from Windup Attendance. */
export type SlipState = "missing" | "submitted" | "verified" | "rejected" | "not_required" | "hidden";

export const MODE_LABELS: Record<TransportMode, string> = {
  team_bus: "Team bus",
  carpool: "Carpool",
  drive_self: "Driving myself",
  student_driver: "Student driver",
  parent_dropoff: "Parent drop-off / pick-up",
  other: "Other",
};

export interface PersonRef {
  userId: string;
  name: string;
  avatarUrl: string | null;
  slip: SlipState;
  /** Preferred pickup location id (staff views only; null otherwise). */
  pickup?: string | null;
}

export interface ChaperoneDto {
  email: string;
  name: string | null;
  phone: string | null;
}

export interface VehicleDto {
  id: number;
  kind: VehicleKind;
  label: string;
  leg: VehicleLeg;
  capacity: number;
  /** "To" departure time; null if not set. */
  departAt: number | null;
  /** "From" departure time; null if not set. */
  returnAt: number | null;
  departLocation: string | null;
  notes: string | null;
  templateId: string | null;
  status: VehicleStatus;
  /** Cars: who drives. */
  driverKind: DriverKind | null;
  driverName: string | null;
  /** Shown to staff and riders. The parent page hides student drivers' phones unless configured. */
  driverPhone: string | null;
  driverUserId: string | null;
  offeredBy: PersonRef | null;
  chaperones: ChaperoneDto[];
  /** Buses: chaperone limits from the template (defaults min 1, max 1). */
  chaperoneMin: number;
  chaperoneMax: number;
  riders: { to: PersonRef[]; from: PersonRef[] };
  seatsLeft: { to: number; from: number };
  /** Waiting for a seat, in order. */
  waitlist?: { to: PersonRef[]; from: PersonRef[] };
  /** Daily shuttles: the day (YYYY-MM-DD, team timezone) and who rides it. */
  serviceDate?: string | null;
  shuttleRiders?: PersonRef[];
  /** Map link for the pickup place (config map_url, else a maps search). */
  departMapUrl?: string | null;
  /** Round-trip miles driven (cars), for the mileage log. */
  miles?: number | null;
  /** Riders marked on board, per leg (staff views). */
  boarded?: Partial<Record<BoardingLeg, string[]>>;
}

export interface TransportEventSummary {
  id: string;
  title: string;
  location: string | null;
  startAt: number;
  endAt: number;
  allDay: boolean;
  status: "scheduled" | "cancelled";
  enabled: boolean;
  ruleId: string | null;
  /** Linked Windup Attendance event id, if attendance tracks it. */
  attendanceEventId: string | null;
  modes: TransportMode[];
  deadlineAt: number | null;
  /** Sign-ups closed (deadline passed or locked by an admin). */
  closed: boolean;
  /** An admin closed sign-ups early. */
  locked?: boolean;
  /** Modes come from a per-event override, not the rule. */
  modesOverridden?: boolean;
  /** The deadline is a per-event override, not computed from the rule. */
  deadlineOverridden?: boolean;
  counts: {
    /** Students with an answer for at least one leg. */
    answered: number;
    /** Roster students attending (or expected) with no answer yet. */
    noAnswer: number;
    seatsLeft: number;
    pendingApprovals: number;
    busesWithoutChaperone: number;
    slipsMissing: number;
  };
  /** Maps search link for the venue. */
  venueMapUrl?: string | null;
  /** Tracked by hand (no rule matched). */
  manual?: boolean;
}

export interface SignupDto {
  userId: string;
  leg: Leg;
  mode: TransportMode;
  vehicleId: number | null;
  note: string | null;
  /** For modes that need approval (drive_self): false until a mentor approves. */
  approved: boolean;
  /** On the waiting list for vehicleId (no seat yet); position starts at 1. */
  waitlisted?: boolean;
  waitlistPosition?: number | null;
}

export interface TransportBoard {
  event: TransportEventSummary;
  vehicles: VehicleDto[];
  /** Answers not tied to a vehicle, per leg. */
  buckets: Record<Leg, { mode: TransportMode; people: (PersonRef & { note: string | null; approved: boolean })[] }[]>;
  /** Roster students with no answer for that leg. */
  noAnswer: Record<Leg, PersonRef[]>;
  /** Signups waiting for approval (drive_self). */
  pendingSignups: (PersonRef & { leg: Leg; mode: TransportMode })[];
  parentLink: { active: boolean; createdAt: number | null; viewCount: number; expiresAt: number | null } | null;
  /** The viewer may edit (admin or coordinator). */
  canEdit: boolean;
  /** The viewer's email and the vehicles they chaperone. */
  me: { email: string; chaperoning: number[]; phone: string | null };
  pickupLocations: { id: string; name: string; mapUrl: string | null }[];
}

export interface EventSettingsPatch {
  enabled?: boolean;
  modes?: TransportMode[] | null; // null = back to the rule default
  deadlineAt?: number | null; // null = back to the computed deadline
  locked?: boolean;
}

export interface VehicleInput {
  kind: VehicleKind;
  label: string;
  leg: VehicleLeg;
  capacity: number;
  departAt?: number | null;
  returnAt?: number | null;
  departLocation?: string | null;
  notes?: string | null;
  driverKind?: DriverKind | null;
  driverName?: string | null;
  driverPhone?: string | null;
}

export interface ChaperoneInput {
  /** Omit to sign yourself up. */
  email?: string;
  name?: string | null;
  phone?: string | null;
}

export interface AssignInput {
  userId: string;
  leg: Leg;
  mode: TransportMode;
  vehicleId?: number | null;
  note?: string | null;
}

export interface MentorProfile {
  email: string;
  name: string | null;
  phone: string | null;
}

export interface RulePreviewItem {
  title: string;
  startAt: number;
  allDay: boolean;
  ruleId: string | null;
  /** Already tracked (transport_events row exists). */
  tracked: boolean;
  calendarId?: string;
  gcalEventId?: string;
  location?: string | null;
}

/** One vehicle a student may pick for a leg. */
export interface VehicleOption {
  id: number;
  kind: VehicleKind;
  label: string;
  seatsLeft: number;
  departAt: number | null;
  returnAt: number | null;
  departLocation: string | null;
  driverName: string | null;
  /** No seats left: the student can join the waiting list. */
  full?: boolean;
  /** Leaves from the student's preferred pickup spot (listed first). */
  nearMe?: boolean;
  pickupLocationId?: string | null;
  departMapUrl?: string | null;
}

export interface MyRide {
  leg: Leg;
  signup: SignupDto | null;
  vehicle: VehicleDto | null;
  options: VehicleOption[];
}

export interface MyTransportEvent {
  event: TransportEventSummary;
  /** Modes this event allows. */
  modes: TransportMode[];
  closed: boolean;
  rides: Record<Leg, MyRide>;
  /** Cars I offered for this event. */
  myCars: VehicleDto[];
  slip: SlipState;
  /** My RSVP in Windup Attendance, if the event is linked there. */
  rsvp: "attending" | "not_attending" | null;
  /** Daily shuttles for this event (empty unless the rule turns them on). */
  shuttles?: { date: string; vehicle: VehicleDto; signedUp: boolean; full: boolean }[];
}

export interface MyTransport {
  events: MyTransportEvent[];
  pickupLocations?: { id: string; name: string; mapUrl: string | null }[];
  /** My preferred pickup spot, used to list nearby carpools first. */
  myPickup?: string | null;
}

export interface MySignupInput {
  mode: TransportMode;
  vehicleId?: number | null;
  note?: string | null;
  /** The vehicle is full: join its waiting list instead of failing with 409. */
  waitlist?: boolean;
}

export interface OfferInput {
  leg: VehicleLeg;
  driverKind: DriverKind;
  /** Parent drivers: typed by the student. Student drivers: defaults to the student's name. */
  driverName?: string | null;
  driverPhone: string;
  /** Seats for other students (not counting the driver or the student offering). */
  capacity: number;
  departAt?: number | null;
  returnAt?: number | null;
  departLocation?: string | null;
  notes?: string | null;
}

export type OfferPatch = Partial<Omit<OfferInput, "driverKind">> & { miles?: number | null };

export interface TrackEventInput {
  calendarId: string;
  gcalEventId: string;
  /** Bus templates to create for it (default none). */
  buses?: string[];
}

export interface PreviewResult {
  items: RulePreviewItem[];
  /** Config errors when previewing unsaved YAML. */
  errors?: string[];
}

export interface BoardingInput {
  userId: string;
  leg: BoardingLeg;
  onBoard: boolean;
}

export interface RollCall {
  event: TransportEventSummary;
  vehicle: VehicleDto;
  leg: BoardingLeg;
  riders: (PersonRef & { onBoard: boolean; boardedAt: number | null; boardedBy: string | null })[];
  onBoard: number;
  missing: number;
}
