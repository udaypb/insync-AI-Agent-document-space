FROM python:3.11-slim

WORKDIR /app

# Copy the shared python packages first to allow caching
# bust-cache: 2026-06-30c
COPY packages/py_shared ./packages/py_shared

# Copy the API code and requirements
COPY apps/api/requirements.txt ./apps/api/
RUN pip install --no-cache-dir -r apps/api/requirements.txt

COPY apps/api ./apps/api

# Set PYTHONPATH so the API can import insync_shared
ENV PYTHONPATH="/app/packages/py_shared"

WORKDIR /app/apps/api

# The port environment variable is set by docker-compose, default to 4000
EXPOSE 4000

CMD ["python", "main.py"]
