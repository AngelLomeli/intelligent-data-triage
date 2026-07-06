# Intelligent Data Triage Platform (IDTP)

A high-performance automation engine that instantly captures inbound messages (like Telegram), uses AI to extract structured business data, and seamlessly syncs it all to your CRM (HubSpot). 

Built to handle unpredictable traffic spikes without ever dropping a lead.

---

## 🚀 The Problem It Solves

Most basic Zapier or Make.com automations break when too many messages arrive at once, or when a CRM API temporarily goes down. This leads to missing data, frustrated sales teams, and lost revenue.

**This platform is built differently.** It uses an enterprise-grade "event-driven" architecture to guarantee that every single message is securely saved first, and then processed smoothly in the background.

## ✨ Key Business Benefits

- **Zero Dropped Leads:** If HubSpot goes down or limits our requests, the system automatically pauses and retries later. No data is ever lost.
- **Handles Viral Traffic Spikes:** Built to absorb massive influxes of messages instantly, queuing them safely without crashing or timing out.
- **Structured, Reliable AI:** We use strict guardrails around OpenAI to ensure the data pushed to your CRM is always formatted correctly—no messy, unpredictable AI text.
- **Built for Scale, Priced for Startups:** Avoids the high per-task costs of traditional integration platforms by leveraging a lightweight, highly efficient serverless infrastructure.

---

## 🎥 See It In Action
Watch a brief walkthrough of the platform capturing live data, processing it through AI, and appearing in HubSpot: 
*[Link to Loom video]*

---

## 🛠 Technical Documentation & Deployment

For developers and technical evaluators, the underlying infrastructure is built on **Supabase Edge Functions, PostgreSQL, pg_net, and pg_cron**.

Detailed technical guides can be found in the `docs/` directory:
- [Local Quick Start & Deployment](docs/deployment.md) *(coming soon)*
- [Security & Architecture](docs/security.md) *(coming soon)*
- [Environment Secrets](docs/secrets.md) *(coming soon)*

---

## 🧪 Testing & Open Source
[![CI](https://github.com/your-username/telegram-hubspot-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/your-username/telegram-hubspot-triage/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Fully tested using offline fetch-interceptors to guarantee reliability without relying on live APIs during deployment.
