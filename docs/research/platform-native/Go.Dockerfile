# syntax=docker/dockerfile:1
# The check script supplies only a static Go binary, CA roots and an empty volume.
FROM scratch
COPY --chmod=0755 lists-web /lists-web
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --chown=10001:10001 --chmod=0700 rootfs/ /
USER 10001:10001
WORKDIR /data
ENV LISTS_WEB_LISTEN=0.0.0.0:8080 \
    LISTS_WEB_DATA=/data \
    TMPDIR=/data/tmp
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD ["/lists-web", "healthcheck"]
ENTRYPOINT ["/lists-web"]
