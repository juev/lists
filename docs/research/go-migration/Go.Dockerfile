# syntax=docker/dockerfile:1
# The build context is prepared by check-go-image.sh, not the checkout.
FROM scratch
COPY lists-web /lists-web
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --chown=10001:10001 --chmod=0700 rootfs/ /
USER 10001:10001
WORKDIR /data
ENV LISTS_GO_PREVIEW_DATA=/data \
    LISTS_GO_PREVIEW_WRITE=1 \
    TMPDIR=/data/tmp
VOLUME /data
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD ["/lists-web", "healthcheck"]
ENTRYPOINT ["/lists-web"]