# SIPREC Artificial Intelligence Platform for Recording Phones in Built-In Bridge Mode

## Record, AI Identify, Transcribe, Summarize, On-Premise and External

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache_2.0-blue?style=for-the-badge)](LICENSE) [![Node.js](https://img.shields.io/badge/Node.js-v26-brightgreen?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org) [![FFmpeg](https://img.shields.io/badge/FFmpeg-v6.1-blue?style=for-the-badge&logo=ffmpeg&logoColor=white)](https://ffmpeg.org) [![Whisper.cpp](https://img.shields.io/badge/Whisper.cpp-black?style=for-the-badge)](https://github.com/ggerganov/whisper.cpp) [![Llama.cpp](https://img.shields.io/badge/Llama.cpp-black?style=for-the-badge)](https://github.com/ggerganov/llama.cpp) [![PostgreSQL](https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/) [![API Docs](https://img.shields.io/badge/API-Docs-blue?style=for-the-badge)](https://ssv1907.github.io/siprec-platform/)

**Enterprise SIP-base On-Premise Speech Analytics, Voice Biometrics & Call Recording Platform (RFC 7866) as Encrypted vs Non-Encrypted Phone Profiles**
> [!CAUTION]
> **The first LDAP user who logs into the application automatically becomes an administrator.**
> 
**SIPREC AI** is a self-hosted, enterprise-grade call recording and speech intelligence platform built for **Cisco Unified Communications Manager (CUCM 15 SU3 tested)** and **Cisco Meeting Server (CMS 3.13 tested)** as Conference Bridge. It captures real-time SIPREC (RFC 7866) media streams **RTP/SRTP**, performs local neural speaker diarization and biometric speaker identification, transcribes conversations with Whisper, and generates structured meeting protocols using a local or external LLM — with zero cloud dependencies with the ability to flexibly output calls that are in line for the AI pipeline to the **corporate GPU ASR service**.

---

## Key Features

### 1. Real-Time SIPREC & Conference Ingestion

- **RFC 7866 SIPREC Bridge**: Terminates SIPREC `INVITE` sessions via **Drachtio SIP Server** and records dual-channel (`near_end` / `far_end`) RTP/RTPS streams via **FreeSWITCH**.
- **CUCM & CMS Metadata Parsing**: Extracts participant identities, directory numbers, and device names, and synchronizes live participant rosters with **Cisco Meeting Server (CMS)** conferences.
- **Live Call Monitor (SSE)**: Real-time dashboard with live call duration timers, speaker recognition badges, and dynamic viewport-based pagination.

### 2. Local AI Post-Processing Pipeline

- **VAD & Neural Diarization**: Strips silence and segments multi-speaker audio using **Sherpa-ONNX** (`pyannote` segmentation + speaker clustering).
- **Voice Biometrics & Rolling Enrollment**:
  - Matches speakers against corporate voiceprints stored in **PostgreSQL 18 + `pgvector`** (256-dimensional cosine similarity).
  - **CUCM AXL Rolling Enrollment**: Automatically rotates temporary recording profiles across employee lines on a nightly schedule to collect clean reference voiceprints.
  - **Shadow Enrollment Mode**: Collects voiceprints silently from `near_end` channels without exposing unverified names in transcripts until enrollment completes.
  - **Voiceprint Deduplication**: Detects surname or profile changes in CUCM and merges historical call records and embeddings.
- **ASR & Meeting Protocols**:
  - High-accuracy speech-to-text via **`whisper.cpp`** (or external OpenAI-compatible ASR) with interactive timestamped transcripts (click any utterance to seek audio).
  - Automated summaries, discussion topics, agreements, and action items via **`llama.cpp`** (Gemma-2) or an external LLM, with optional target-language translation.

### 3. Security, Administration & Operations

- **Active Directory / LDAP Authentication & RBAC**: Role-based access control (`admin`, `supervisor`, `controller`) with JWT sessions.
- **Immutable Security Audit Log**: Tracks configuration changes, user role updates, and biometric operations.
- **Live Service Health Monitor & Daily Digest**: Built-in `systemd` journald error aggregator (`siprec-frontend`) plus automated morning HTML health & benchmark email reports (`mailsender/`).
- **Multi-Language Interface (`EN` / `RU` / `ES` + LLM Generator)**: Instant UI language switching and one-click generation of new UI translation dictionaries via the local LLM.
---
### 4. Screenshots
<img width="1696" height="901" alt="1out" src="https://github.com/user-attachments/assets/e3f8279f-2bf5-47a7-8685-0afd3f8b2199" />
<img width="1673" height="790" alt="liveDashboardOut" src="https://github.com/user-attachments/assets/f64699c9-dc3b-4535-926a-d13bdca7ad98" />
<img width="1709" height="828" alt="2out" src="https://github.com/user-attachments/assets/5ec06812-186a-4eb4-8cae-bc25df569065" />
<img width="1677" height="790" alt="archiveDasboardOut" src="https://github.com/user-attachments/assets/15058590-c9f4-435b-9315-d44c37a02c61" />
<img width="1677" height="788" alt="modal1out" src="https://github.com/user-attachments/assets/c9da8945-fa1d-4577-b7bf-fb097e0400bf" />
<img width="1677" height="791" alt="adminInterface" src="https://github.com/user-attachments/assets/56d931d3-5fdc-4e4f-b5d8-e5fbc30ef42d" />
<img width="1675" height="787" alt="audiLogs" src="https://github.com/user-attachments/assets/aef464d2-0473-423d-b65e-2fd4ce55a711" />
<img width="1675" height="792" alt="systemLogs" src="https://github.com/user-attachments/assets/4f09a8c8-732f-4f66-a34c-f555e4898422" />

---
### Architecture Overview

```mermaid
flowchart LR
    CUCM["Cisco UCM 15<br/>(BiB / Gateway / CMS)"] -- "SIPREC (SIP + RTP)" --> INGEST["Drachtio + FreeSWITCH<br/>(siprec-ingest.service)"]
    INGEST -- "Stereo WAV + Metadata" --> PG[("PostgreSQL 18<br/>+ pgvector")]
    INGEST -- "Live Events (SSE)" --> API["REST API & Vue 3 UI<br/>(siprec-api + siprec-frontend)"]
    API <-- "Archive, Biometrics, Audit & Settings" --> PG
    API <-- "LDAP Auth" --> AD["Active Directory"]

    PG -- "Job Queue" --> WORKER["AI Pipeline Worker<br/>(siprec-worker.service)"]
    WORKER --> SHERPA["1. Sherpa-ONNX<br/>(VAD + Diarization)"]
    SHERPA --> BIO["2. WeSpeaker<br/>(256-d Embeddings)"]
    BIO --> ASR["3. Whisper.cpp / GPU ASR<br/>(Speech-to-Text)"]
    ASR --> LLM["4. Llama.cpp / External LLM<br/>(Summary & Protocol)"]
    LLM -- "Transcript, Protocol & MP3" --> PG

    CUCM <-- "AXL SOAP + Informix SQL" --> SYNC["CUCM Sync & Rolling Enrollment<br/>(siprec-cucm-sync.service)"]
    SYNC <--> PG
```

---

### Repository Clone & Initial Setup

> **Note:** Prerequisite installation (PostgreSQL 18 + `pgvector`, FreeSWITCH, Drachtio, `whisper.cpp`, `llama.cpp`, `systemd` units, and Cisco UCM 15 SIPREC configuration) is covered step-by-step in **[DEPLOYMENT.md](DEPLOYMENT.md)**.

1. **Clone the Repository**:

   ```bash
   git clone https://github.com /opt/siprec-platform
   cd /opt/siprec-platform
   ```

2. **Create Environment Configuration**:

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

3. **Install Node.js Dependencies**:

   ```bash
   npm ci --omit=dev --prefix backend
   npm ci --omit=dev --prefix frontend
   npm ci --omit=dev --prefix mailsender
   npm ci --omit=dev --prefix tools/audit
   ```

4. **Run Static AST, SQL & Config Audit**:
   ```bash
   node tools/audit/run-test.js --all
   ```

---

### Project Structure

```text
├── backend/
│   ├── core/               # Configuration loader, PostgreSQL pool, JWT/RBAC middleware
│   ├── integrations/       # CUCM AXL, CMS API, LDAP, Whisper & Llama clients
│   ├── modules/            # SIPREC ingest, audio pipeline, biometrics, archive, RBAC routes
│   ├── scripts/            # CUCM AXL synchronization CLI scripts
│   └── server.js           # REST API & SSE server (siprec-api.service)
├── frontend/
│   ├── public/js/          # Vue 3 ESM components, router, stores, i18n dictionaries
│   ├── views/              # Eta HTML layouts & modular UI partials
│   └── server.js           # Express + Eta Web UI & API proxy (siprec-frontend.service)
├── db/
│   ├── modules/            # Modular PostgreSQL 18 + pgvector DDL definitions
│   └── schema.sql          # Master PostgreSQL 18 + pgvector schema
├── mailsender/             # Daily health & analytics email digest (siprec-digest.service)
├── tools/
│   ├── audit/              # Static AST, dependency, .env, HTML & DB schema validator
│   └── test-cucm-multiline.js # Multi-line CUCM AXL getPhone/updatePhone diagnostic tool
├── .github/workflows/      # Automated TypeDoc portal deployment to GitHub Pages
├── .env.example            # Environment variables template
├── DEPLOYMENT.md           # Full Ubuntu & Cisco UCM 15 production deployment guide
├── LICENSE                 # Apache License 2.0
└── NOTICE                  # Copyright & third-party attribution notices
```

---

### Documentation & License

- **API & Architecture Reference**: Auto-generated TypeDoc portal at **[ssv1907.github.io/siprec-platform](https://github.io)**.
- **Production Deployment**: Step-by-step Linux & Cisco UCM setup in **[DEPLOYMENT.md](DEPLOYMENT.md)**.
- **License**: Licensed under the **Apache License, Version 2.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

Copyright © 2026 **Sergey Sergeev**.
