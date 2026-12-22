FROM python:3.11-slim
WORKDIR /app
RUN pip install --no-cache-dir confluent-kafka==2.8.2 psycopg[binary]==3.2.9
COPY . .
CMD ["python", "-u", "simulator.py"]
