# The build context is the root of the repository.
FROM ubuntu:24.04
COPY docker/setup.sh /usr/local/sbin/faultline-setup
RUN --mount=type=secret,id=ca sh /usr/local/sbin/faultline-setup iptables faketime procps ca-certificates python3-venv
WORKDIR /app
ENV PATH=/app/venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONPATH=/app
COPY adapters/celery/requirements.txt ./
RUN --mount=type=secret,id=ca \
    if [ -f /run/secrets/ca ]; then export PIP_CERT=/run/secrets/ca; fi; \
    python3 -m venv venv && pip install --no-cache-dir --disable-pip-version-check -r requirements.txt
COPY adapters/kit/python/faultline_kit ./faultline_kit
COPY adapters/celery/*.py ./
