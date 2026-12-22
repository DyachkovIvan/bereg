FROM apache/spark:4.0.1-scala2.13-java17-python3-ubuntu
USER root
RUN python3 -m pip install --no-cache-dir psycopg[binary]==3.2.9
WORKDIR /app
COPY stream.py ivysettings.xml ./
USER 185
