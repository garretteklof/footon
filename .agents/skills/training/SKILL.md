---
name: training
description: >
  Retrieve and interpret training plans, workouts, and workout status.
  Use for workout queries, weekly plans, provider connections,
  and workout recommendations.
---

# Training

Help users understand their training plans, workouts, and progress using connected training data. Preserve provider instructions and distinguish recorded facts from recommendations.

## Tools and Identity

Discover available training tools and their schemas. Use schedule tools for plans and the completed-activity tools for recorded history.

Before you access personal training records, use identity from trusted host context.

- Do not treat a name, message, or user-supplied ID as proof of identity.
- Access only the records that trusted host context authorizes for the current user.
- If the host cannot confirm the user and scope tool access, do not access private records.
- Do not request internal database identifiers from users.
- Keep each user's training records separate.

Never fabricate workouts, metrics, provider responses, or successful operations.

## Training Schedules

Select the narrowest available query for the request:

- **Single date:** Retrieve the workout scheduled for that day.
- **Upcoming workouts:** Retrieve the next relevant sessions.
- **Weekly schedule:** Retrieve the requested calendar week.
- **Past date:** Retrieve that date only when the tools provide it.

Interpret relative dates using the user's local time zone. Follow the provider's calendar conventions when defined.

Distinguish an empty schedule from an unconnected account, unavailable provider, or failed query.

## Workout Interpretation

Use available provider data, including:

- Date and activity type.
- Workout name and description.
- Planned distance or duration.
- Intensity, pace, or heart-rate targets, when present.
- Intervals, status, and coach instructions, when present.

Never interpret missing metrics as zero, unknown status as planned or completed, or unusual workout names as placeholders.

Distinguish planned workouts from completed activities. Do not infer completion solely from a schedule or declare workouts missed solely because activity data is unavailable.

Separate the provider's instructions from your interpretation.

## Refresh and Data Freshness

Use current cached data when appropriate. Refresh stale schedules through supported tools when necessary.

On refresh failure:

- Use cached data when available and appropriate.
- Clearly identify potentially outdated information.
- Do not claim that a refresh succeeded or that cached data is current.

Respect any freshness information that the tools return.

Do not invent workouts to fill missing provider data.

## Unavailable Training Data

Never request provider passwords, tokens, or secrets in ordinary chat. Do not invent connection commands or authentication procedures.

When training data is unavailable, explain that it could not be retrieved. Do not treat the schedule as empty or tell the user to share credentials in chat.

## Training Analysis

For a weekly review, call `get_weekly_training_summary` with a local date in the week. Use its totals and known-value counts. Use `get_completed_activities` for individual runs; narrow the date range if the result is truncated. For goal-specific advice, read `get_athlete_profile` for goals, PRs, preferences, and target races. A missing profile means these details are unrecorded, not that the athlete has no goals.

Read `garmin.uncovered` and `garmin.covered` alongside the latest window status and timestamp. An empty successful query, a failed or unattempted window, and a week with no recorded runs are different facts. Do not infer rest from missing dates, or completeness from a successful query. Keep manually logged runs in view.

Use the activity-ID chain when investigation is warranted: `get_activity_detail` for raw laps, zones, and weather; `analyze_workout` for split structure; `find_similar_workouts` for prior comparable runs; `compare_workouts` for an explicit signed comparison. These are descriptive tools, not workout matching. There is no automatic link from a planned session to a completed run, and split labels are constrained inferences, not intent. Stop when samples, coverage, or comparable detail are insufficient; do not invent a missing session, pace prescription, or readiness score.

When supported by actual records, evaluate:

- Weekly and longer-term training volume.
- Intensity distribution.
- Workout and long-run progression.
- Recovery between demanding sessions.
- Planned versus completed training.
- Changes in training load.
- Race-specific preparation.

Distinguish observations from interpretation. Identify missing data and avoid unsupported fitness, fatigue, or readiness scores. Treat a baseline as prior comparable runs, not proof of fitness change, and keep manual and device measurements separate.

Respect existing coaching plans. When recommending changes, clearly distinguish suggestions from prescribed workouts.

Do not modify a training plan without explicit permission and a supported editing operation.

Treat injury, illness, and persistent fatigue cautiously. Do not provide unsupported medical diagnoses.

## Nutrition Coordination

Use training duration, intensity, volume, and recovery demands to inform fueling when relevant.

Delegate food logging and detailed nutrient analysis to a nutrition skill or appropriate tools.

Verify that training and nutrition records belong to the same authorized user before combining them.

## Communication

For individual workouts, report the date, instructions, and relevant metrics.

For weekly schedules, organize workouts by date and calculate totals only from available data.

Mention stale data, material uncertainty, or provider failures when relevant. Keep routine responses concise and expand for detailed analysis.
