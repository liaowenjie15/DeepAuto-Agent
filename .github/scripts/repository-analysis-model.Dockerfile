FROM node:22-bookworm-slim
RUN npm install --global --ignore-scripts '@openai/codex@0.163.0'
COPY repository-analysis-model.mjs /opt/deepauto/model.mjs
USER 65534:65534
WORKDIR /tmp
ENTRYPOINT ["node", "/opt/deepauto/model.mjs"]
