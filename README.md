# TRAMPER India

TRAMPER India is a React website for discovering travel packages and destinations, viewing travel photography, and managing published site content. The repository contains the Vite frontend, an authenticated admin area, Supabase data services and SQL migrations, and Supabase Edge Functions that integrate with Cloudinary.

> **Protect credentials:** this guide intentionally documents configuration variable names, not their values. Never commit `.env.local`, Supabase service-role keys, Cloudinary API secrets, access tokens, or other credentials. Use the deployment platform's secret manager for server-side values.

## Contents

- [Features](#features)
- [UI and routes](#ui-and-routes)
- [Technology](#technology)
- [Run locally](#run-locally)
- [Environment configuration](#environment-configuration)
- [Project structure](#project-structure)
- [Supabase and media setup](#supabase-and-media-setup)
- [Tests and quality checks](#tests-and-quality-checks)
- [Security notes](#security-notes)

## Features

- Responsive public travel site with shared navigation, search, footer, and reusable cards.
- Published package and destination listings, detail pages, and package search.
- Gallery with published image content and a keyboard-operable lightbox.
- Company contact details, social links, and homepage hero settings loaded from Supabase, with local content and media fallbacks where implemented.
- Admin sign-in and administrator-membership checks.
- Admin tools for packages and itineraries, destinations, Gallery images, homepage hero media, and company settings.
- Cloudinary image and video upload flows with server-side signing and verification.
- Gallery image removal with protected, retryable Cloudinary cleanup support in the Edge Function and SQL migration sources.
- Supabase row-level security (RLS) policies and database functions defined by the migration files.

## UI and routes

### Public site

| Route | Page |
| --- | --- |
| `/` | Homepage: hero, featured packages, benefits, destinations, about preview, Gallery, testimonials, enquiry links, and footer |
| `/packages` | Published package catalogue and search results |
| `/packages/:slug` | Package details, itinerary, images, inclusions, and exclusions |
| `/destinations` | Published destination catalogue |
| `/destinations/:slug` | Destination details and associated published packages |
| `/about` | About page |
| `/gallery` | Published Gallery and image lightbox |
| `/contact` | Contact page |
| `/privacy` | Privacy-policy placeholder; provide approved policy text before launch |
| `/terms` | Terms-and-conditions placeholder; provide approved terms before launch |

Unknown routes show the site's not-found page. The shared header includes responsive navigation and travel search; the footer and contact links use the company settings where available.

### Admin

The admin area lives under `/admin` and requires an authenticated user with administrator membership. Its routes are:

| Route | Admin page |
| --- | --- |
| `/admin/login` | Administrator sign-in |
| `/admin/dashboard` | Admin overview |
| `/admin/packages` | Manage packages |
| `/admin/packages/new` | Create a package |
| `/admin/packages/:id/edit` | Edit a package |
| `/admin/destinations` | Manage destinations |
| `/admin/media` | Manage Gallery images and publication status |
| `/admin/settings` | Company profile and homepage hero media |

Admin data access is implemented in the `src/admin` and `src/services` modules and is subject to Supabase authorization and RLS. Hiding an admin link in the UI is not an authorization control.

## Technology

- React 19 and React Router
- Vite 8
- Supabase JavaScript client, Supabase Postgres/RLS, and Deno Edge Functions
- Cloudinary for hosted image and video assets
- GSAP and ScrollTrigger for motion
- Swiper for carousels
- Lucide React for icons
- Vitest for tests and Oxlint for linting

## Run locally

Install dependencies and start the development server:

```bash
npm install
npm run dev
```

Vite prints the local URL in the terminal. Configure the required public environment variables first; see [Environment configuration](#environment-configuration).

Create a production build and serve it locally:

```bash
npm run build
npm run preview
```

## Environment configuration

The browser app reads these Vite variables:

| Variable | Purpose | Exposure |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | Supabase project URL used by the browser client | Public project configuration |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Supabase publishable/anon key used by the browser client | Public key; authorization must be enforced by RLS and server checks |

Create a local `.env.local` file with values from your own Supabase project. Do not copy real values into this README or commit them. The repository ignore rules exclude local environment files.

The Edge Functions also require server-side settings, depending on the function:

- Shared Supabase configuration: `SUPABASE_URL` and `SUPABASE_ANON_KEY` or `SUPABASE_PUBLISHABLE_KEY`.
- Cloudinary credentials: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET`.
- Gallery signing preset: `CLOUDINARY_GALLERY_IMAGE_UPLOAD_PRESET`.
- Hero video signing preset: `CLOUDINARY_HERO_VIDEO_UPLOAD_PRESET`.
- Gallery deletion: `SUPABASE_SERVICE_ROLE_KEY` for narrowly scoped server-side cleanup RPCs.

Configure these values as Supabase Edge Function secrets. Do not use the Cloudinary API secret or Supabase service-role key in `VITE_*` variables, React code, browser requests, or source control. The `VITE_` prefix makes a value available to client-side code.

## Project structure

```text
.
|-- public/                         Static assets served as-is
|   `-- assets/                     Public brand assets
|-- src/
|   |-- App.jsx                     Public routes and page composition
|   |-- App.css                     Public UI styles
|   |-- index.css                   Global styles
|   |-- admin/                      Admin app, authentication, and data services
|   |-- assets/                     Bundled images and logos
|   |-- contexts/                   Shared React contexts
|   |-- data/                       Local fallback and display data
|   |-- hooks/                      Public data hooks
|   |-- lib/supabase.js             Browser Supabase client
|   |-- providers/                  Public settings provider
|   `-- services/                   Public data, settings, and hero-media services
|-- supabase/
|   |-- functions/                  Deno Edge Functions and shared helpers
|   `-- migrations/                 SQL schema, RLS, and database function changes
|-- index.html                      Vite HTML entry point
|-- package.json                    Scripts and dependencies
`-- vite.config.js                  Vite configuration
```

### Useful source files

- `src/App.jsx`: router, shared public layout, and public page components.
- `src/admin/AdminApp.jsx`: admin routes, authentication gates, and admin screens.
- `src/data/`: local company, package, destination, Gallery, and testimonial data.
- `src/services/publicTravelService.js`: published packages, destinations, and search.
- `src/services/companySettingsService.js`: public and admin company settings.
- `src/services/heroMediaService.js`: hero media reads, uploads, verification, and publishing.
- `src/admin/data/`: admin package, destination, Gallery, and package-image operations.
- `src/lib/supabase.js`: browser Supabase client initialization.
- `supabase/functions/_shared/`: shared Supabase authorization and Cloudinary helpers.

## Supabase and media setup

The frontend expects a configured Supabase project for published travel data, company settings, Gallery content, and admin operations. Database migrations in `supabase/migrations/` define schema changes, policies, and RPCs. Review the existing project's migration history and each migration before applying it; do not assume files in this repository have already been applied to a particular Supabase project.

Migration files currently included:

- `20261208235726_package_management.sql` - package management and package save operations.
- `20261209005820_package_images.sql` - package image records and save operations.
- `20261209140500_site_hero_media.sql` - homepage hero-media configuration and upload rate limiting.
- `20261209223000_hero_video_rate_limit_operations.sql` - separate hero video operation limits.
- `20261210000500_site_settings.sql` - company/site settings.
- `20261210010000_gallery_management.sql` - Gallery records, policies, and upload rate limits.
- `20261210020000_gallery_safe_deletion.sql` - guarded Gallery cleanup jobs, reference checks, and retry operations.

The migration files are source, not a deployment mechanism. Apply them only through the approved workflow for the target project and in the required order. In particular, review the safe Gallery deletion migration against the live schema before deploying the matching deletion function. Hero video support also requires its reviewed migration, configured secrets, and explicitly deployed Edge Functions.

### Edge Functions

Function source currently included:

- `cloudinary-sign-gallery-image` - signs and verifies Gallery image uploads.
- `cloudinary-delete-gallery-image` - admin-only Gallery association removal and guarded Cloudinary cleanup.
- `cloudinary-sign-video` - signs and verifies homepage hero video uploads.
- `cloudinary-delete-hero-video` - guarded cleanup for replaced hero videos.

The functions use authenticated admin checks and server-side Cloudinary credentials. Review the [Gallery signing notes](./supabase/functions/cloudinary-sign-gallery-image/README.md) and [hero video deployment notes](./supabase/functions/cloudinary-sign-video/README.md) for upload restrictions, required secrets, database prerequisites, and deployment guidance. Review the deletion function source as well; it does not have a separate README. Do not deploy functions or apply SQL migrations to production without reviewing their source and validating the target project's schema and configuration.

The package-image service calls a package-image signing function by name; that function's source is not included in this repository. Confirm that it is already deployed and correctly configured in the target Supabase project before relying on admin package-image uploads.

## Tests and quality checks

Run the test suite:

```bash
npm test
```

Run the linter:

```bash
npm run lint
```

Check the production build:

```bash
npm run build
```

Tests cover public data services, admin authentication and data services, media handling, and package compatibility. Supabase Edge Function deployment and live database/Cloudinary behavior require validation in a configured environment; local unit tests do not deploy or validate those services.

## Security notes

- Never commit `.env.local`, API secrets, access tokens, private keys, or Supabase service-role credentials.
- Keep server credentials in Supabase Edge Function secrets or an approved secret manager. Do not expose them through Vite's `VITE_*` variables.
- The browser's Supabase publishable key is not a substitute for authorization. Enforce access with RLS, verified administrator membership, and server-side checks.
- Review SQL migrations and Edge Function code before applying or deploying them; verify the target project's migration state first.
- Keep uploads and deletion paths behind the server-side verification, authorization, and reference checks implemented by the functions.
- The privacy policy and terms routes are placeholders and must be completed with approved content before public launch.
