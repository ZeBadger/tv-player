cd /home/matt/vscode/tv-player
docker compose pull --ignore-buildable
docker compose build --pull tv-player
docker compose up -d
