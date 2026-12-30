# Shareabouts API Dataset Setup Guide

This guide describes how to provision and configure a Shareabouts API dataset for a PB Boston (Ideas in Action) cycle, connect it to `shareabouts-pbboston`, configure required indexes and API keys, and set up staff permission groups.

---

## 1. Overview

`shareabouts-pbboston` stores both idea-collection and voting data in a Shareabouts API dataset:

- **Idea collection** uses `places`, `comments`, and `support` submission sets.
- **Voting** uses `ballots` and `surveys` submission sets attached to a dedicated **ballotbox `Place`** inside the same dataset.
- Attributes prefixed with `anonymous_` (for example, `anonymous_proposals`, `anonymous_age`, `anonymous_neighborhood`) are automatically stripped from the submission record and stored separately as `AnonymousValues` by Shareabouts API to keep ballots and survey responses disconnected from `voter_id`.

---

## 2. Create the Dataset and Ballotbox Place

1. Log in to the Shareabouts API Django Admin for your environment (for example, `https://shareaboutsapi.poepublic.com/admin/`).
2. Under **DataSets**, create a new dataset for the PB cycle (matching the convention of previous cycles, e.g., `pbboston-cycle3` under the owner account).
3. Record the full dataset URL root (for example, `https://shareaboutsapi.poepublic.com/api/v2/<owner>/datasets/<dataset-slug>`). This becomes `SHAREABOUTS_DATASET_ROOT`.
4. Add allowed **Origins** (CORS) for any browser origins that will call the API directly (local dev, staging, and production domains).
5. Create the **ballotbox `Place`** inside the dataset (typically located at Boston City Hall, with a descriptive type/name identifying it as the ballotbox). For example, `POST` the following to the dataset:
   ```json
   {
       "type": "Feature",
       "geometry": {
           "type": "Point",
           "coordinates": [-71.05797, 42.36062]
       },
       "properties": {
           "submitter": null,
           "visible": true,
           "location_type": "ballot_box"
       }
   }
   ```
6. Record the numeric primary key (`id`) of the ballotbox `Place`. This becomes `SHAREABOUTS_BALLOTBOX_ID`.

---

## 3. Required Data Indexes (`DataIndex`)

> [!IMPORTANT]
> Every voting dataset **must** define a `DataIndex` for `voter_id`. Without this index, `shareabouts-api` silently falls back to loading every ballot or survey in the dataset into Python and parsing its JSON blob row-by-row on every duplicate check.

In the Shareabouts API Admin for the dataset, under **Inline Data Indexes** (or **Data indexes**), add:

| Attribute name | Attribute type | Purpose |
| :--- | :--- | :--- |
| `voter_id` | `string` | Fast indexed lookups for `GET .../ballots?voter_id=...` and `GET .../surveys?voter_id=...` duplicate/status checks |

### Migrating an Existing Dataset from `id_hash` to `voter_id`

If an existing dev, staging, or prod dataset previously indexed `id_hash`:

1. Add a new `DataIndex` row with **Attribute name** = `voter_id` and **Attribute type** = `String`.
2. Saving the `DataIndex` automatically triggers re-indexing for any existing submissions that already contain `voter_id`.
3. You may leave the old `id_hash` index in place temporarily during rollout for safe rollback, then remove it once no running service queries `id_hash`.

> [!NOTE]
> `voter_id` is an opaque unique identifier (such as a Strivacity `sub` UUID or a random UUID for manual voter support codes). Any `voter_id` derived from PII (such as a phone number or email address) is SHA-256 hashed in `shareabouts-pbboston` via `hash_pii_voter_id()` before being stored or queried here.

---

## 4. API Keys and Least-Privilege Permissions

Create two API keys on the dataset in Shareabouts API Admin (under **Api keys**), each scoped to the minimum permissions required.

### Public Dataset Key (`SHAREABOUTS_DATASET_KEY`)

Used by the public-facing web application for idea collection (`places`, `comments`, `support`). Do **not** grant access to `ballots` or `surveys` on this key.

| Submission set | Retrieve | Create | Update | Destroy | Access protected |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `places` | Yes | Yes | No | No | No |
| `comments` | Yes | Yes | No | No | No |
| `support` | Yes | Yes | No | Yes | No |
| `ballots` | No | No | No | No | No |
| `surveys` | No | No | No | No | No |

### Ballotbox Key (`SHAREABOUTS_BALLOTBOX_KEY`)

Used **exclusively server-side** by `sa_vote` (`strivacity_session`, `generate_code`, `submit_ballot`, `check_ballot`, `submit_survey`, `check_survey`) to verify whether a `voter_id` has already submitted and to record ballots and surveys.

| Submission set | Retrieve | Create | Update | Destroy | Access protected |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `ballots` | Yes | Yes | No | No | Yes |
| `surveys` | Yes | Yes | No | No | Yes |

Set **Default dataset permissions** (`DataSetPermission`) on the dataset to match public read-only/submission policy without exposing protected (`private_*`), `ballots`, or `surveys` data.

---

## 5. Admin & Staff Groups (`Group` and `GroupPermission`)

Staff users log into `/admin/` using their Shareabouts API accounts. Group membership is scoped to the active dataset root and mapped to flavor settings in `src/flavors/<flavor>/config.yml`.

| Group name (in Shareabouts API) | Flavor `config.yml` key | Default in code | Purpose & Recommended Permissions |
| :--- | :--- | :--- | :--- |
| `place-editors` | `place.editors`, `place.moderators` | — | Moderate, edit, and review submitted ideas and view `private_*` submitter fields. Grant `retrieve`, `create`, `update`, `destroy`, and `can_access_protected` on `places`, `comments`, and `support`. |
| `voter supporters` | `ballot.voter_support_group` | `voter supporters` | Authorized to open the **Voter Support** modal and call `POST /admin/generate-code` to issue 7-day manual voter support codes. |
| `ballot managers` | `ballot.manager_group` | `admin` | Authorized to access `/admin/ballot/` and commit Git-backed proposal edits and translations. |
| Report viewers *(e.g. `ballot managers` or a dedicated `report-viewers` group)* | — | — | Required for `/admin/report/` to load voting totals and anonymized breakdowns (`ballots`, `ballots/anonymous`, `surveys/anonymous`). Grant `retrieve` (and `can_access_protected` if reading protected `ballots`/`surveys` records) on `ballots` and `surveys`. |

> [!TIP]
> Check `src/flavors/<flavor>/config.yml` for the exact group names configured for your cycle (for example, Cycle 3 sets `ballot.voter_support_group: voter supporters`, `ballot.manager_group: ballot managers`, and `place.moderators: place-editors`).

---

## 6. Environment Variables Reference

Configure these variables in your environment file (`.env`, `.env.cycle3.local`, GCP Secret Manager, or Cloud Run service configuration):

```bash
SHAREABOUTS_DATASET_ROOT=https://shareaboutsapi.poepublic.com/api/v2/<owner>/datasets/<dataset-slug>
SHAREABOUTS_DATASET_KEY=<public-dataset-api-key>
SHAREABOUTS_BALLOTBOX_ID=<numeric-ballotbox-place-id>
SHAREABOUTS_BALLOTBOX_KEY=<server-only-ballotbox-api-key>
```

---

## 7. Verifying the Setup

1. **Check the `voter_id` index in Django Admin**: Confirm the dataset lists `voter_id` (`string`) under its data indexes.
2. **Verify API connectivity from `shareabouts-pbboston`**:
   ```bash
   dotenv -e <path-to-env-file> python src/manage.py shell
   ```
   ```python
   from django.conf import settings
   from sa_util.api import ShareaboutsApi

   api = ShareaboutsApi(
       {'data': {'dataset_root': settings.SHAREABOUTS['DATASET_ROOT']}},
       request=None,
       api_key=settings.SHAREABOUTS['BALLOTBOX_KEY'],
   )
   print(api.get('ballots', voter_id='nonexistent-check'))
   ```
   A successful response returns `{'metadata': {'length': 0, ...}, 'results': []}` (HTTP `200`).
3. **Verify group membership**: Log in to `/admin/` as a staff user and confirm access to the **Ideas**, **Votes**, **Ballot**, and **Voter Support** workflows expected for that user's groups.
