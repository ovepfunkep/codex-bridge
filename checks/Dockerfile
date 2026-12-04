# The owner supplies a vetted, locally provisioned Linux toolchain image.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
RUN mkdir -p /work /opt/bridge && chown 10001:10001 /work
COPY Invoke-BridgeCheck.ps1 /opt/bridge/Invoke-BridgeCheck.ps1
COPY browser-preview.mjs run-browser-preview.mjs /opt/bridge/
RUN chmod 0444 /opt/bridge/Invoke-BridgeCheck.ps1 /opt/bridge/browser-preview.mjs /opt/bridge/run-browser-preview.mjs
USER 10001:10001
