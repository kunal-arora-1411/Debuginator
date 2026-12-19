FROM python:3.12-slim
WORKDIR /bench
ENV PYTHONDONTWRITEBYTECODE=1 PIP_ROOT_USER_ACTION=ignore PIP_DISABLE_PIP_VERSION_CHECK=1
# wrk makes the web requests
RUN apt-get update -qq && apt-get install -qq -y --no-install-recommends wrk > /dev/null
COPY requirements.txt .
RUN pip install -q --no-cache-dir -r requirements.txt
COPY *.py ./
CMD ["python", "run.py"]
