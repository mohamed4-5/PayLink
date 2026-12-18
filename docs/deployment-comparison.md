# Deployment comparison: local vs two cloud options

Workload: API (stateless, 1+ containers), 2 workers, PostgreSQL, mock billers (in production, real billers).
Prices are approximate list prices for a small setup in a European/Middle-East region at the end of 2026;
check the providers' calculators before quoting them.

| | Local (current): docker compose on a team laptop, GitHub self-hosted runner | Cloud option 1: one virtual machine (e.g. AWS EC2 t3.medium / Azure B2s) running the same compose file | Cloud option 2: managed containers + managed database (e.g. AWS ECS Fargate + RDS PostgreSQL, or Azure Container Apps + Azure Database for PostgreSQL) |
|---|---|---|---|
| **Monthly cost** | 0 (laptop already owned); electricity | About 30-45 USD (VM) + 5-10 USD disk/backup | About 80-200 USD: containers billed per vCPU-second (3-4 small tasks), managed PostgreSQL 15-60 USD (single zone) or double for a standby, load balancer about 20 USD |
| **Setup effort** | Lowest: `docker compose up`; pipeline deploys with `scripts/deploy.sh` | Low: same compose file, plus SSH/runner on the VM, firewall, TLS | Highest: task definitions, networking, secrets manager, database migration job, IaC (Terraform/Bicep) |
| **Scaling** | None beyond one laptop; manual `--scale app=N` behind no load balancer | Vertical (bigger VM); horizontal only by hand | Automatic horizontal scaling of the API on CPU or requests; workers scale on queue length; database scales vertically, read replicas possible |
| **Availability** | Laptop off = system off; no backups by default | One VM in one zone; restart policies; snapshots | Tasks spread across zones and replaced automatically; managed database with automatic backups and optional multi-zone standby |
| **Operational risk** | Highest: single machine, secrets on a laptop, not reachable from the internet (billers cannot call back) | Medium: we patch the OS, database on the same VM as the app, backups are our job | Lowest for infrastructure, but higher configuration complexity and cost surprises; vendor lock-in through managed services |
| **Security** | Fine for coursework only | Must harden the VM, close the database port, add TLS | IAM roles, managed secrets, private networking, encryption at rest by default |
| **Fit for PayLink** | Development, demo and grading | Pilot or staging environment | Production: money and regulators require backups, multi-zone database and audited access |

**Recommendation.** Keep the local deployment for the course. For a real launch use option 2, because the
database holding customer money needs managed backups, point-in-time recovery and a standby, and the
busiest day of the month needs automatic API scaling. Option 1 is a cheap staging environment using the
exact compose file and pipeline we already have.
