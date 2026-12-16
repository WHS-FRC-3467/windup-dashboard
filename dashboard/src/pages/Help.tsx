import type { ReactNode } from "react";
import { Link } from "react-router";
import { PageHeader, useIsAdmin } from "../components";

/**
 * Plain-language guide for admins (and mentors) who don't know how the bot works inside.
 * Keep button names here in sync with the labels on the other pages.
 */

const SECTIONS: { id: string; title: string; admin?: boolean }[] = [
  { id: "how-it-works", title: "How it works" },
  { id: "pages", title: "The pages" },
  { id: "post", title: "Post or repost an event", admin: true },
  { id: "who", title: "See who's coming" },
  { id: "responses", title: "Close or reopen responses", admin: true },
  { id: "checkin", title: "Run check-in with the QR code", admin: true },
  { id: "manual", title: "Check someone in by hand" },
  { id: "slips", title: "Permission slips", admin: true },
  { id: "changes", title: "Change or cancel an event" },
  { id: "hours", title: "Hours and attendance" },
  { id: "review", title: "Roster review and varsity letters" },
  { id: "activity", title: "The Activity log" },
  { id: "settings", title: "Change settings", admin: true },
  { id: "access", title: "Give someone access", admin: true },
  { id: "types", title: "Event types", admin: true },
  { id: "recipes", title: "Common situations" },
  { id: "trouble", title: "When something goes wrong" },
];

/** A button or label exactly as it appears on screen. */
function Ui({ children }: { children: ReactNode }) {
  return <b className="ui-label">{children}</b>;
}

function Section({ id, children }: { id: string; children: ReactNode }) {
  const s = SECTIONS.find((x) => x.id === id)!;
  return (
    <section id={id} className="card help-section" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>
        {s.title} {s.admin && <span className="admin-tag">Admin</span>}
      </h2>
      {children}
      <p className="help-top small">
        <a href="#top">Back to top ↑</a>
      </p>
    </section>
  );
}

export function HelpPage() {
  const admin = useIsAdmin();
  return (
    <div className="help" id="top">
      <PageHeader title="Help" />
      <p className="help-lead">
        How to use Windup Attendance, step by step. You don't need to know anything technical. Sections marked <span className="admin-tag">Admin</span> need
        an admin account{admin ? "; you have one" : ". You're a mentor, so you can read everything, request parts, add tracking numbers and check people in, but can't press the admin buttons"}.
      </p>

      <nav className="card help-toc" aria-label="Help topics">
        <h2>Topics</h2>
        <ol>
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a href={`#${s.id}`}>{s.title}</a>
              {s.admin && <span className="admin-tag">Admin</span>}
            </li>
          ))}
        </ol>
      </nav>

      <Section id="how-it-works">
        <p>Windup Attendance keeps track of who is coming to team events, who actually showed up, and who has turned in a permission slip. It works like this:</p>
        <ol className="steps">
          <li>
            <strong>Google Calendar is the source.</strong> Mentors add events to the team calendar as usual. The bot reads the calendar and sorts each event into
            a type (for example <em>Competition</em>, <em>Team meeting</em> or <em>Outreach</em>) based on words in its title.
          </li>
          <li>
            <strong>The bot posts each event in Slack</strong> at the time set for its type, with two buttons: <Ui>I will attend</Ui> and{" "}
            <Ui>I will not make it</Ui>. The post shows who has answered and updates itself as people click.
          </li>
          <li>
            <strong>Reminders.</strong> Students in the roster's Slack groups who haven't answered get a direct message (DM) from the bot before the event.
          </li>
          <li>
            <strong>Responses close</strong> a set time before the event (for example 3 days before a competition). After that the buttons stop working
            unless an admin reopens them.
          </li>
          <li>
            <strong>Permission slips.</strong> For events that need one, a student who clicks <Ui>I will attend</Ui> gets a DM with an{" "}
            <Ui>Upload permission slip</Ui> button. Their photos are saved to the team Shared Drive, and a mentor marks them verified.
          </li>
          <li>
            <strong>Check-in.</strong> At the event, an admin shows a QR code on a screen. Students scan it with their phone to check in.
          </li>
          <li>
            <strong>Hours and attendance</strong> are worked out from check-ins and shown on the <Link to="/attendance/people">People</Link> page.
          </li>
        </ol>
        <p className="tip">
          The bot checks the calendar and does its work every <strong>5 minutes</strong>. If you change something in Google Calendar, give it about 5
          minutes to show up here and in Slack.
        </p>
      </Section>

      <Section id="pages">
        <p>
          Windup Attendance is one app inside <strong>Windup Dashboard</strong>. The <Link to="/">home page</Link> shows a tile for each app with what's coming
          up. Use the app menu next to the logo to switch apps; the tabs beside it belong to the app you're in.
        </p>
        <dl className="help-defs">
          <dt>
            <Link to="/attendance/events">Events</Link>
          </dt>
          <dd>
            Every event the bot knows about. Switch between <Ui>Upcoming</Ui> and <Ui>Past</Ui>, filter by <Ui>Type</Ui>, and click a row to open the event.
            The columns show ✅ attending, ❌ not attending, ⏳ no response, how many checked in, and how many slips are missing.
          </dd>
          <dt>
            <Link to="/attendance/activity">Activity</Link>
          </dt>
          <dd>A history of every button click: who signed up, who changed their answer, and who tried to answer after responses closed.</dd>
          <dt>
            <Link to="/attendance/people">People</Link>
          </dt>
          <dd>Everyone on the roster, with their hours, attendance rate, check-ins and responses. Click a name to see that person's history.</dd>
          <dt>
            <Link to="/attendance/review">Roster review</Link>
          </dt>
          <dd>Each student's attendance month by month, flagged below 50%, with notes from check-ins, and their membership and varsity letter progress.</dd>
          {admin && (
            <>
              <dt>
                <Link to="/settings">Settings</Link>
              </dt>
              <dd>Admins only. Who can use the dashboard, who is expected to respond, and the rules for each event type.</dd>
            </>
          )}
        </dl>
        <p>
          The status badges on events mean: <span className="badge">Not posted</span> the bot hasn't put it in Slack yet;{" "}
          <span className="badge badge-good">Posted</span> it's in Slack; <span className="badge badge-warn">Responses closed</span> the buttons no longer
          accept answers; <span className="badge badge-bad">Cancelled</span> it was removed or cancelled in Google Calendar, or an admin cancelled it on its
          event page.
        </p>
      </Section>

      <Section id="post">
        <p>Events are posted automatically on schedule. You only need these buttons if you want to post early or bring an old post back to the top of the channel.</p>
        <ol className="steps">
          <li>
            Open <Link to="/attendance/events">Events</Link> and click the event.
          </li>
          <li>
            If it hasn't been posted yet, click <Ui>Post now</Ui>. It appears in the event type's Slack channel right away.
          </li>
          <li>
            If it's already posted but buried in the channel, click <Ui>Repost</Ui>. The bot posts a fresh copy, and the old post changes to "Reposted below"
            with its buttons removed. Nobody's answers are lost.
          </li>
        </ol>
      </Section>

      <Section id="who">
        <p>Open the event from <Link to="/attendance/events">Events</Link>. The page shows the totals at the top and three lists:</p>
        <ul>
          <li>
            <strong>Attending</strong> and <strong>Not attending</strong>: everyone who clicked a button, with the time they answered. "changed 2 times" means
            they switched their answer; click it to see each change.
          </li>
          <li>
            <strong>No response</strong>: people in the roster's Slack groups who haven't answered yet. These are the people who get reminder DMs.
          </li>
        </ul>
        <p>
          Someone marked "not on the roster" answered but isn't in the expected Slack groups (for example a mentor or parent). They're still counted, but they
          don't get reminders. Use <Ui>Download CSV</Ui> to get the list as a spreadsheet.
        </p>
      </Section>

      <Section id="responses">
        <p>
          The <strong>Responses</strong> row on an event page shows whether answers are <span className="badge badge-good">Open</span> or{" "}
          <span className="badge badge-warn">Closed</span>, with buttons to change that. This works for every kind of event.
        </p>
        <h3>Reopen responses</h3>
        <ol className="steps">
          <li>Open the event and click <Ui>Reopen responses…</Ui></li>
          <li>
            Tick <Ui>Notify people who haven't answered</Ui> if you want the bot to DM everyone on the roster who hasn't answered yet. Leave it unticked to
            reopen quietly.
          </li>
          <li>
            Click <Ui>Reopen responses</Ui>. The Slack post gets its buttons back and shows "🔓 Responses reopened".
          </li>
        </ol>
        <p>
          If you reopen <em>before</em> the event starts, answers stay open until it starts. If you reopen <em>after</em> it has started (handy for a meeting
          that's already underway), answers stay open until it ends. Answers that come in while reopened are marked late. You can't reopen an event that has
          already ended.
        </p>
        <h3>Close responses early</h3>
        <p>
          Click <Ui>Close responses</Ui> and confirm. The buttons stop working immediately. If you change your mind, <Ui>Undo early close</Ui> puts it back on
          the normal schedule.
        </p>
      </Section>

      <Section id="checkin">
        <p>Use a laptop connected to a projector or TV, or a tablet propped up by the door.</p>
        <ol className="steps">
          <li>
            Open the event and click <Ui>Show check-in QR</Ui>. The button only appears for event types that have check-in turned on.
          </li>
          <li>
            Click <Ui>Full screen</Ui> so the code is big enough to scan from a distance.
          </li>
          <li>
            Beside the code, <strong>Coming</strong> lists who said they'd attend but hasn't checked in, and <strong>Checked in</strong> lists who has, newest
            first. Names move across within about 10 seconds of a scan. To hide the names, turn off <Ui>Show names on the check-in screen</Ui> in{" "}
            {admin ? <Link to="/settings#s-checkin">Settings</Link> : "Settings"}. <Ui>Show Slack profile pictures next to the names</Ui> there adds a small
            picture beside each one.
          </li>
          <li>
            Students open their phone camera, point it at the code and tap the link. The first time, they tap <strong>Sign in with Slack</strong>. After that
            their phone remembers them for about six months.
          </li>
          <li>
            They see a green "checked in" screen. If they arrive after the late time, it says so and they're marked <span className="badge badge-warn">Late</span>.
          </li>
          <li>
            When everyone is in, click <Ui>Stop</Ui> (or just close the tab).
          </li>
        </ol>
        <p>
          Check-in only works during the event's <strong>check-in window</strong>, shown on the event page (for example from 2 hours before a meeting until it
          ends). Outside the window, scanning shows "Check-in isn't open yet" or "Check-in is closed".
        </p>
        <p className="tip">
          The code changes every few seconds, so a photo of it sent to a friend at home stops working quickly. You can change how often it changes in{" "}
          {admin ? <Link to="/settings#s-checkin">Settings</Link> : "Settings"} → Windup Attendance → <Ui>Check-in QR code changes every (seconds)</Ui>.
        </p>
      </Section>

      <Section id="manual">
        <p>For a student without a phone, or one whose phone won't scan:</p>
        <ol className="steps">
          <li>Open the event and find the student in the lists further down the page.</li>
          <li>
            Click <Ui>Check in</Ui> next to their name. They get a check-in marked <span className="badge">Manual</span> with your email recorded.
          </li>
        </ol>
        <p>
          Made a mistake? Click <Ui>Undo</Ui> next to the check-in time and confirm. Mentors can undo only the check-ins they made; admins can undo any.
        </p>
      </Section>

      <Section id="slips">
        <p>For event types that need permission slips (such as competitions), the event page has a <strong>Permission slip</strong> column.</p>
        <h3>What students do</h3>
        <ol className="steps">
          <li>
            They click <Ui>I will attend</Ui> in Slack.
          </li>
          <li>
            The bot DMs them an <Ui>Upload permission slip</Ui> button. They take a clear photo of every signed page (or attach a PDF) and submit.
          </li>
          <li>
            When the team uses the 4-H form, the same message links to a copy already filled in with the student's name, the event, its dates, the
            address and how the team is getting there (from the team bus and ride options in Transport). Families print it or fill it in on a phone and
            sign it. On the event page, <Ui>Download form</Ui> gets a copy with the name left blank, and admins can <Ui>Edit wording</Ui> of the
            description box.
          </li>
          <li>The photos go into a folder for that event inside the team's "E-SIGNED FORMS" Shared Drive. The bot sends reminders as the due date gets close.</li>
        </ol>
        <h3>What you do</h3>
        <ul>
          <li>
            <span className="badge badge-info">Submitted</span>: click <Ui>View photo</Ui> to check it, then <Ui>Verify</Ui>. The student gets a DM saying
            they're all set.
          </li>
          <li>
            If it's wrong (missing signature, blurry), click <Ui>Reject</Ui> and type the reason. The student gets the reason and is asked to upload again.
          </li>
          <li>
            Handed you a paper copy? Click <Ui>Paper slip received</Ui>. It shows as <span className="badge badge-good">Verified</span> with "paper copy".
          </li>
          <li>
            <Ui>Clear</Ui> removes the status so it shows as <span className="badge badge-bad">Missing</span> again.
          </li>
        </ul>
        <p>
          Mentors and anyone else outside the student groups show <strong>Not needed</strong>. The <strong>Slips missing</strong> number on the Events list
          counts students who said they're attending but have no slip yet.
        </p>
      </Section>

      <Section id="changes">
        <p>
          <strong>Always make changes in Google Calendar</strong>, not in Slack. Within about 5 minutes the bot picks them up:
        </p>
        <ul>
          <li>
            <strong>New time or place:</strong> the Slack post updates and shows "⚠️ Updated" with what changed. Answers are kept.
          </li>
          <li>
            <strong>Cancelled or deleted:</strong> the Slack post is marked ❌ CANCELLED, the buttons are removed, and everyone who said they'd attend gets a
            DM.
          </li>
          <li>
            <strong>Skipping a meeting:</strong> add an all-day entry such as "NO 3467 Meeting" on that day. Meetings that day are treated as cancelled and
            aren't posted.
          </li>
        </ul>
        <p>
          The event page has an <Ui>Open in Google Calendar ↗</Ui> link to jump straight to the calendar entry.
        </p>
        <p>
          <strong>Cancelling without touching the calendar:</strong> admins can press <Ui>Cancel event…</Ui> on the event page and add an optional reason.
          It works like a calendar cancellation: responses and check-ins close, the Slack post is marked ❌ CANCELLED, and everyone who said they'd attend
          gets a DM (unless the event has already ended). The event stops counting toward hours, check-ins and attendance rate, and its transport plan is
          cancelled too. The calendar sync won't bring it back. <Ui>Reinstate event</Ui> undoes it without DMing anyone, and any check-ins come back.
        </p>
      </Section>

      <Section id="hours">
        <p>
          The <Link to="/attendance/people">People</Link> page lists everyone with these columns. Click a column heading to sort by it.
        </p>
        <dl className="help-defs">
          <dt>Hours</dt>
          <dd>The scheduled length of every event the person checked in to. All-day events count a set number of hours per day (for example 8).</dd>
          <dt>Attendance</dt>
          <dd>Check-ins divided by the past posted events they were expected at, counted from when they first used the bot.</dd>
          <dt>Not productive</dt>
          <dd>
            How many check-ins an admin marked <Ui>Not productive</Ui> on an event page. The person still counts as checked in (and as attending), but that
            event gives them no hours. Students don't see the mark. To undo it, click <Ui>Undo</Ui> in the event page's <Ui>Productivity</Ui> column.
          </dd>
        </dl>
        <p>
          To get hours for a date range (for awards or letters), set <Ui>Hours from</Ui> and <Ui>to</Ui>, then click <Ui>Download hours CSV</Ui>. It opens in
          Excel or Google Sheets.
        </p>
        <p>Click a person's name to see every event they were invited to, what they answered, whether they checked in, and their slip status.</p>
        <p className="tip">Hours only count for event types that have "Counts toward hours" turned on, and only if the person checked in.</p>
      </Section>

      <Section id="review">
        <p>
          The <Link to="/attendance/review">Roster review</Link> page has one column per month of the season. Each cell is the student's attendance at core
          events that month. A month below the threshold (50% unless Settings say otherwise) turns red once it ends; the <Ui>Season</Ui> column is the
          season so far. Tick <Ui>Flagged only</Ui> before the end-of-month review.
        </p>
        <p>
          Click a month to write a note, for example what was said at a check-in with two mentors. Notes are for staff only: students never see them, and
          neither does the Claude connector. Mentors and admins can both write them.
        </p>
        <p>
          The <Ui>Member</Ui> and <Ui>Letter</Ui> columns count the membership and varsity letter requirements a student has met this season. Click a
          student for the full list. Hover over (or tap) the <Ui>Season</Ui>, <Ui>Flags</Ui>, <Ui>Member</Ui> and <Ui>Letter</Ui> headings
          for what each requirement is and where it comes from in the handbook. Letter hours are core and bonus meeting hours from September through May. District Events, fundraisers and outreach
          come from check-ins at event types marked with what they <Ui>Count as</Ui> (Settings → Event types). An admin ticks a student's leadership role
          and enters seasons from before Windup on the student's page. Students see their own progress on their home page and My events.
        </p>
        <p className="tip">
          Competitions usually have QR check-in off, so check students in by hand at a District Event, or it won't count toward their letter.
        </p>
      </Section>

      <Section id="activity">
        <p>
          The <Link to="/attendance/activity">Activity</Link> page lists every answer, newest first. Use the filters to narrow it down by person, event, or dates, and{" "}
          <Ui>Clear filters</Ui> to reset. Click <Ui>Load more</Ui> at the bottom for older entries.
        </p>
        <p>
          Lines that say "tried to respond … after responses closed" are clicks that were turned away. If you see several of those, you might want to{" "}
          <a href="#responses">reopen responses</a>.
        </p>
        <p>
          Tick <Ui>Show bot DMs</Ui> to also see every direct message the bot sent: RSVP reminders, permission slip requests and reminders, cancellation
          notices, transport updates and so on, with the exact text. DMs Slack refused are marked <span className="badge badge-bad">Not delivered</span>{" "}
          with the reason. The box only changes what you see; it doesn't change any settings. <Ui>Download CSV</Ui> includes the DMs while it's ticked.
        </p>
      </Section>

      <Section id="settings">
        <p>
          Everything on the <Link to="/settings">Settings</Link> page is a form, so you don't have to edit any code. Use the <Ui>Form</Ui> tab. The{" "}
          <Ui>YAML</Ui> tab is the same settings as text, for technical users.
        </p>
        <p>
          The form is grouped into <strong>General</strong> (calendars, who can sign in, the roster, which apps are on), then one group per app
          (<strong>Windup Attendance</strong>, <strong>Windup Transport</strong>). Use the <Ui>On this page</Ui> list on the left (on a phone,{" "}
          <Ui>Jump to a section…</Ui> at the top) to go straight to a section, an event type or a transport rule.
        </p>
        <ol className="steps">
          <li>Make your changes. The box at the bottom says ✔ Settings are valid, or lists what to fix.</li>
          <li>
            Optional: click the button under <strong>Preview matching events</strong> to see which upcoming calendar events would match which type with your
            changes, before you save.
          </li>
          <li>
            Click <Ui>Save and commit</Ui>. The change takes effect right away and is also saved to the team's public GitHub so there's a record of it.
            Email addresses (the access list and transport coordinators) are the exception: they stay private and are never put on GitHub.
          </li>
          <li>
            Changed your mind before saving? <Ui>Discard changes</Ui>.
          </li>
        </ol>
        <p>
          The <strong>History</strong> table lists every saved version, who saved it and when. Durations are written like <code>30m</code> (minutes),{" "}
          <code>24h</code> (hours), <code>7d</code> (days) or <code>1w</code> (weeks). Times are 24-hour, like <code>18:00</code>.
        </p>
        <p className="tip">
          If someone else saved settings while you were editing, saving is refused with a <Ui>Reload</Ui> button. Reload (your unsaved edits are lost) and make
          them again. If it says the change was saved but "not committed to
          GitHub", the change is still working. Let the team's technical lead know so they can fix the GitHub connection.
        </p>
      </Section>

      <Section id="access">
        <p>The dashboard uses Google sign-in. Only email addresses on the access list, or in a Google Group listed there, can get in.</p>
        <ol className="steps">
          <li>
            Go to <Link to="/settings">Settings</Link> → <strong>Dashboard access</strong>.
          </li>
          <li>
            Add their Google email on its own line under <Ui>Admins</Ui> (can change things) or <Ui>Mentors</Ui> (can look, request parts, add tracking
            numbers and check people in). Or add them to a Google Group listed under <Ui>Admin groups</Ui> or <Ui>Mentor groups</Ui>: everyone in the group
            gets in, and someone removed from the group loses access within 15 minutes.
          </li>
          <li>
            Click <Ui>Save and commit</Ui>. They can sign in straight away.
          </li>
        </ol>
        <p>
          You can't remove yourself from the admin list; the page stops you so you don't lock yourself out. Students don't need dashboard access: they use
          Slack and the QR code.
        </p>
        <h3>Who is expected to respond</h3>
        <p>
          Under <strong>Roster</strong>, <Ui>Default user groups expected to respond</Ui> are the Slack groups (like @students) whose members show under "No
          response" and get reminders. To add a student, add them to that Slack group in Slack; the bot picks it up within an hour. Use{" "}
          <Ui>Exclude these Slack users</Ui> for people in the group who shouldn't be chased, such as mentors.
        </p>
      </Section>

      <Section id="types">
        <p>
          Each event type is a set of rules. Open <Link to="/settings">Settings</Link> and scroll to <strong>Event types</strong>. Each type has these parts:
        </p>
        <dl className="help-defs">
          <dt>Which calendar events match</dt>
          <dd>
            Words in the event title that make it this type, and words that rule it out. For example a competition matches "district" or "scrimmage" but not
            "meeting". Not case-sensitive.
          </dd>
          <dt>Slack</dt>
          <dd>The channel to post in, and which Slack groups should respond (leave empty to use the roster's default groups).</dd>
          <dt>When to post</dt>
          <dd>
            <strong>Weekly</strong> posts all of the coming week's events on one day and time (good for meetings). <strong>Lead time</strong> posts each event a
            set time before it (good for competitions, e.g. 21 days ahead).
          </dd>
          <dt>Reminders and responses</dt>
          <dd>When to DM people who haven't answered, and whether and when to close responses before the event.</dd>
          <dt>Permission slip</dt>
          <dd>Whether a slip is needed, when it's due, and when to remind students.</dd>
          <dt>Check-in and hours</dt>
          <dd>Whether QR check-in is on, when the window opens, when arrivals count as late, and whether the event counts toward hours.</dd>
        </dl>
        <p>
          <strong>Order matters:</strong> the first type whose rules match wins. Use the ↑ ↓ arrows to put the most specific types first. Add a type with the
          button under the list.
        </p>
        <p className="tip">
          Don't change a type's <Ui>Id</Ui> once events use it; change the <Ui>Name</Ui> instead. After changing match words, always run{" "}
          <strong>Preview matching events</strong> to check that real events still land in the right type.
        </p>
      </Section>

      <Section id="recipes">
        <h3>Getting ready for a competition</h3>
        <ol className="steps">
          <li>Make sure the competition is on the team Google Calendar with a title the competition type recognizes (e.g. "District Championship").</li>
          <li>
            Check that it shows on <Link to="/attendance/events">Events</Link> with the type <em>Competition</em>. It's posted automatically a few weeks ahead.
          </li>
          <li>
            Over the following weeks, watch the ✅ ⏳ and <strong>Slips missing</strong> numbers. Verify slips as they come in.
          </li>
          <li>On the day, open the event and show the check-in QR code. Check in anyone without a phone by hand.</li>
        </ol>
        <h3>A student says the buttons don't work</h3>
        <p>
          Responses are probably closed. Open the event: if the Responses row says <span className="badge badge-warn">Closed</span>, click{" "}
          <Ui>Reopen responses…</Ui>. Or just ask them and record it yourself by checking them in when they arrive.
        </p>
        <h3>An event never showed up in Slack</h3>
        <ol className="steps">
          <li>
            Is it on <Link to="/attendance/events">Events</Link>? If not, its title doesn't match any type. Run <strong>Preview matching events</strong> in Settings and
            adjust the title in Google Calendar or the type's match words.
          </li>
          <li>
            If it's listed as <span className="badge">Not posted</span>, its posting time hasn't come yet. Click <Ui>Post now</Ui> to post it early.
          </li>
          <li>If it says Posted but nobody can see it, the channel may be private. Someone in that channel types /invite @Windham Watcher in Slack.</li>
        </ol>
        <h3>A student turned in a paper slip</h3>
        <p>
          Open the event, find the student, and click <Ui>Paper slip received</Ui>. They get a DM telling them they're all set.
        </p>
        <h3>Someone checked in by mistake, or to the wrong event</h3>
        <p>
          Open that event, find them under the lists, and click <Ui>Undo</Ui> next to their check-in.
        </p>
      </Section>

      <Section id="trouble">
        <dl className="help-defs">
          <dt>"Not on the access list" when signing in</dt>
          <dd>Ask an admin to add your Google email in Settings → Dashboard access, or sign in with your team Google account.</dd>
          <dt>A coloured message at the top of an event page</dt>
          <dd>
            Green means it worked. Orange means it was saved but the Slack post couldn't be updated; try again in a minute. Red means it didn't work and
            says why.
          </dd>
          <dt>Slack shows "This app responded with an error"</dt>
          <dd>Something is wrong with the bot's connection to Slack. Tell the team's technical lead; it isn't something you can fix from here.</dd>
          <dt>A student's slip upload failed</dt>
          <dd>They get a DM saying so. Ask them to try again with the button, or take a paper copy and click Paper slip received.</dd>
          <dt>Anything else</dt>
          <dd>
            Note what you clicked and what you saw, take a screenshot, and send it to the team's technical lead. Setup and technical details are in the{" "}
            <a href="https://github.com/WHS-FRC-3467/windup-dashboard/blob/main/docs/SETUP.md" target="_blank" rel="noreferrer">
              setup guide ↗
            </a>
            .
          </dd>
        </dl>
      </Section>
    </div>
  );
}
