Ran command: `Get-ChildItem -Path . -Force`
Viewed README.md:1-200
Viewed README.md:201-264
Ran command: `git log -n 10 --oneline`
Ran command: `Get-ChildItem -Path backend\app -Recurse -File | Select-Object FullName`
Viewed walkthrough_phase9_human_verification.md:1-100
Viewed walkthrough_phase9_human_verification.md:101-200
Viewed package.json:1-24
Viewed package.json:1-20
Ran command: `Get-ChildItem -Path frontend\src -Recurse -File | Select-Object FullName`
Viewed metadata.json:1-9
Viewed server.js:1-60
Viewed main.py:1-100
Viewed main.py:101-206
Viewed README.md:1-63
Ran command: `Get-ChildItem -Path backend\tests -File | Select-Object Name`
Viewed App.jsx:1-100
Viewed models.py:1-100
Viewed models.py:200-344
Ran command: `Get-ChildItem -Path data -File | Select-Object Name, Length`
Ran command: `Get-ChildItem -Path data -Recurse | Select-Object FullName`
Ran command: `Get-ChildItem -Path "data-goods-trains", "goods_forecast"`

# Railway Block Planner — Comprehensive Project Overview

The **Railway Block Planner** is an enterprise-grade railway maintenance block planning, conflict detection, and mathematical optimization platform. It resolves one of the most critical challenges in railway operations: **scheduling necessary track, overhead equipment (OHE), and signaling maintenance ("block possessions") without disrupting scheduled passenger trains, unscheduled freight (goods) traffic, or violating physical safety and equipment constraints.**

---

## 1. Problem Statement & Operational Context

In modern railway networks:
1. **Passenger Trains** run on strict, published timetables.
2. **Freight / Goods Trains** run unscheduled or on dynamic paths based on industrial demand.
3. **Maintenance Blocks** (track tamping, rail replacement, bridge repair, overhead wire inspection) require exclusive physical possession of a track corridor for fixed durations.
4. **Resources & Machinery** (such as specialized Track Tampers, Tower Wagons, and OHE inspection cars) have strictly limited fleet capacities.

When maintenance work is scheduled manually:
- Unforeseen spatial-temporal clashes with trains cause massive cascading delays.
- Maintenance windows are frequently canceled or starved, leading to track degradation and safety risks.
- Safety headway buffers (e.g., 15-minute clearance before and after train movements) are easily breached.

**The Railway Block Planner replaces manual, error-prone planning with an end-to-end automated pipeline combining multi-source data ingestion, freight forecasting, multi-factor AI urgency scoring, Google OR-Tools CP-SAT constraint optimization, and a human-in-the-loop review workflow.**

---

## 2. End-to-End System Architecture

```text
  Railway Data Sources (SMMS, TMS, TDMS, COA, BDMS, Timetable)
                                ↓
             Multi-Source Validation & Canonical Schemas
                                ↓
                 Unified Relational Database (SQLite/SQLAlchemy)
                                ↓
           ┌────────────────────┴────────────────────┐
           ▼                                         ▼
   Goods Train Forecaster                   AI Prioritization Engine
  (COA tracking & confidence)           (5-factor normalized urgency)
           └────────────────────┬────────────────────┘
                                ↓
               Spatial-Temporal Conflict Detector
                                ↓
             Google OR-Tools CP-SAT Solver (Exact Optimizer)
                                ↓
         Human-in-the-Loop Escalation & Verification Pipeline
        (DRAFT ➔ OPERATOR_REVIEW ➔ APPROVED ➔ PUBLISHED)
                                ↓
             Role-Based Frontends (Operator & Employee)
```

---

## 3. Key Architectural Components

### A. Data Foundation & Multi-Source Integration (Phases 1–3)
- **Data Collectors & Normalizers**: Ingests heterogeneous data formats from core railway systems:
  - **SMMS** (Safety & Maintenance Management System): Asset maintenance requests and requisitions.
  - **TMS / TDMS** (Train Management / Track Data Management Systems): Section geometry, track limits, and live train positions.
  - **COA** (Control Office Application): Real-time goods train tracking and route movements.
  - **BDMS** (Block Demand Management System): Existing corridor possession requests.
  - **Timetable**: Scheduled station arrival/departure times, platforms, and sequences.
- **Canonical Pydantic Schemas**: Standardized domain objects defined in [`backend/app/schemas/unified_data.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/schemas/unified_data.py).
- **Persistent Storage**: SQLAlchemy ORM models mapped in [`backend/app/database/models.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/database/models.py) backing SQLite (`railway_block_planner.db`).

---

### B. Predictive Freight Forecasting & Conflict Detection (Phase 4)
- **Goods Train Forecaster** ([`forecast.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/forecast/forecast.py)):
  Predicts transit times and corridor occupancy for unscheduled freight trains using route section graphs and statistical confidence scores.
- **Spatial-Temporal Conflict Detector** ([`conflict_detector.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/scheduler/conflict_detector.py)):
  Continuously monitors for overlaps:
  - **Train vs. Block collisions**: A train occupying a section during an active maintenance window.
  - **Block vs. Block collisions**: Two maintenance gangs attempting possession of overlapping track sections.
  - **Headway Buffer Violations**: Movements infringing the mandatory clearance headway (default: 15 minutes before/after a block).
  - **Resource Contention**: Concurrent operations exceeding equipment fleet capacities.
- **AutoResolver** ([`auto_resolver.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/scheduler/auto_resolver.py)):
  Proposes resolution strategies such as `BLOCK_SHIFT`, `RETRAIN_DELAY`, or `RESOURCE_REALLOCATION`.

---

### C. Multi-Factor AI Prioritization Engine (Phase 5+)
Implemented in [`backend/app/prioritization/`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/prioritization/):
Evaluates maintenance work deterministically across 5 normalized factors ($0 - 100$):
1. **Urgency**: Based on maintenance status and immediate operational requirement.
2. **Criticality**: Normalized rank (Low = 25, Medium = 50, High = 75, Critical = 100).
3. **Overdue Factor**: Scales linearly, maxing at 100 once requested maintenance is 30+ days overdue.
4. **Asset Availability Impact**: Quantifies corridor possession impact ($\ge 8$ hours = maximum impact).
5. **Operational Impact**: Weights required crew size, equipment count, and track importance.

$$\text{Priority Value} = \sum_{k=1}^5 W_k \cdot \text{Factor}_k$$

This score is directly consumed by the CP-SAT optimizer to guide slot assignment decisions.

---

### D. Mathematical Optimization Layer: Google OR-Tools CP-SAT (Phase 5)
Implemented in [`backend/app/optimizer/cp_sat_optimizer.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/optimizer/cp_sat_optimizer.py):

Transforms block planning into an exact Constraint Satisfaction and Optimization problem:

1. **Decision Variables**:
   $$x_{i, s} \in \{0, 1\} \quad \text{where } x_{i, s} = 1 \text{ if request } i \text{ is assigned to candidate slot } s$$

2. **Hard Constraints**:
   - **Slot Uniqueness**: At most one time slot assigned per maintenance request:
     $$\sum_{s \in \text{CandidateSlots}(i)} x_{i, s} \le 1 \quad \forall i$$
   - **Track Exclusivity**: If two slots $s_1$ and $s_2$ overlap in section and time, both cannot be active simultaneously:
     $$x_{i, s_1} + x_{j, s_2} \le 1$$
   - **Train Protection & Headway Clearance**: Pre-filtered windows guarantee zero overlap with passenger trains, active movements, or goods train forecasts with safety buffers.
   - **Equipment Capacity Limits**: For any machinery type $E$ (e.g., Track Tampers, OHE inspection cars) with fleet limit $C_E$:
     $$\sum_{(i, s) \in \text{Active}(E, t)} x_{i, s} \le C_E \quad \forall t$$
   - **Exact Duration Preservation**: Assigned slots preserve the requested maintenance duration exactly ($\text{end}_s - \text{start}_s = \text{duration}_i$).

3. **Multi-Objective Maximization**:
   $$\text{Maximize} \sum_{i, s} x_{i, s} \cdot \Big( W_{\text{sched}} + W_{\text{prio}}(\text{priority}_i) - W_{\text{dev}} \cdot |\text{start}_s - \text{pref}_i| - W_{\text{disrupt}} \cdot (1 - \text{fit}_s) \Big)$$
   - Rewards scheduling work, with higher weight for critical/high-priority assets.
   - Penalizes deviation from the gang's preferred start time.
   - Penalizes lower-fit alternative slots.

Configured via [`config/constraints.yaml`](file:///c:/Users/kk141/source/repos/railway-block-planner/config/constraints.yaml).

---

### E. Human-in-the-Loop Escalation & Multi-Stage Plan Verification (Phase 9)
Implemented in [`human_review_service.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/services/human_review_service.py) and [`phase9_schemas.py`](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/schemas/phase9_schemas.py):

#### 1. Conflict Lifecycle Management:
- **`DETECTED`** ➔ Initial status upon conflict detection.
- **`AUTO_RESOLVED`** ➔ Low/Medium severity items resolved automatically by heuristic rules.
- **`REQUIRES_HUMAN_REVIEW`** ➔ High/Critical severity or non-trivial conflicts escalated with structured `UnresolvedReason` codes (`HIGH_SEVERITY_MANDATORY_REVIEW`, `NO_VIABLE_SLOT`, `RESOURCE_UNAVAILABLE`).
- **`HUMAN_RESOLVED`**, **`DEFERRED`**, or **`REJECTED`** ➔ Operator-driven transitions.

#### 2. Plan Verification Lifecycle:
```text
  [Optimizer] ➔ DRAFT ➔ (submit-review) ➔ OPERATOR_REVIEW
                                                │
                          ┌─────────────────────┴─────────────────────┐
                          ▼ (approve)                                 ▼ (rework)
                       APPROVED                                     DRAFT
                          │
                          ▼ (publish)
                      PUBLISHED
```
- **Employee-Facing Visibility Guarantee**: Only plans in `APPROVED` or `PUBLISHED` states are exposed via `GET /api/plans/published`, preventing unreviewed or experimental plans from impacting field operations.

---

## 4. Frontend & User Experience

The frontend is a modern React 18 SPA bundled with Vite and served by FastAPI or the standalone Node server:
- **Role-Based Access Control**:
  - **Operator View**: Control room experience with optimization controls, timeline adjustments, conflict escalation queues, priority tweaking, and multi-stage approval actions.
  - **Employee / Field View**: Clean view showing only approved/published schedules, assigned maintenance blocks, train traffic forecasts, and read-only plan statuses.
- **Timeline Visualization ([`Timeline.jsx`](file:///c:/Users/kk141/source/repos/railway-block-planner/frontend/src/components/Timeline.jsx))**:
  Custom zero-collision horizontal interval lane-packing algorithm that visualizes trains, goods movements, and maintenance blocks side-by-side along corridor sections.

---

## 5. Technology Stack Summary

| Layer | Technologies / Libraries |
| :--- | :--- |
| **Backend Framework** | Python 3.12+, [FastAPI](file:///c:/Users/kk141/source/repos/railway-block-planner/backend/app/main.py), Uvicorn, Pydantic v2 |
| **Database & ORM** | SQLite (`railway_block_planner.db`), SQLAlchemy ORM |
| **Mathematical Solver** | Google OR-Tools CP-SAT (`ortools.sat.python.cp_model`) |
| **Frontend** | React 18, Vite 6, Tailwind CSS, Lucide Icons |
| **Node API Alternative** | Node.js, Express, tsx ([`server.js`](file:///c:/Users/kk141/source/repos/railway-block-planner/server.js), [`server_db.js`](file:///c:/Users/kk141/source/repos/railway-block-planner/server_db.js)) |
| **Testing Suite** | Pytest (252+ tests across unit, integration, CP-SAT solver, and E2E acceptance) |

---

## 6. How to Run and Evaluate the Project

### 1. Reset / Seed Demo State
Restores canonical baseline trains, movements, maintenance requests, and timetable stops:
```powershell
py -3 backend/scripts/reset_demo_db.py
```

### 2. Run Test Suite
```powershell
py -3 -m pytest backend/tests/ -v
```

### 3. Start Backend API Server
```powershell
py -3 -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000 --reload
```
Interactive Swagger API documentation is available at `http://127.0.0.1:8000/docs`.

### 4. Start Frontend
```powershell
cd frontend
npm run dev
```
Accessible at `http://localhost:5173/` (or via FastAPI root `http://127.0.0.1:8000/` when built with `npm run build`).