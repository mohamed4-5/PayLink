# Mock billers (ElectroCo, AquaCo, TopUpNet) and SMS/push providers.
FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
USER node
EXPOSE 4010
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD node -e "fetch('http://localhost:4010/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
