# SIPREC AI — Bare-Metal Deployment Guide (Ubuntu 24.04)

This guide documents a production-tested, CPU-only bare-metal deployment of **SIPREC AI** on **Ubuntu 24.04 LTS** using **Intel AVX-512** acceleration for local neural inference (no GPU required), `nvm`-managed Node.js, CPU core affinity isolation, and `systemd` service orchestration.

> [!CAUTION]
> Colleagues, this guide most likely does not reflect all the specifics of the project installation, the commands have been restored from server history and the files that were final at the time of writing. I am continuing to work on the functionality and fix bugs
> 
---

## 1. Corporate Proxy Helpers and shell history(Optional)

If your server accesses GitHub, HuggingFace, or APT repositories through an internal HTTP/HTTPS proxy, add `setproxy` and `noproxy` helper functions to `~/.bashrc` so you can toggle outbound proxy access on demand without affecting local `127.0.0.1` traffic:

```bash
cat << 'EOF' >> ~/.bashrc

setproxy() {
  export http_proxy="http://PROXY_HOST:PROXY_PORT"
  export https_proxy="http://PROXY_HOST:PROXY_PORT"
  export HTTP_PROXY="$http_proxy"
  export HTTPS_PROXY="$https_proxy"
  export no_proxy="localhost,127.0.0.1"
  export NO_PROXY="$no_proxy"
}

noproxy() {
  unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY
}
EOF

source ~/.bashrc # for immediate use without reconnect
```

Usage:

- Run `setproxy` before `git clone`, `curl`, `wget`, `nvm install`, `npm ci`, or `git push`.
- Run `noproxy` when testing local services or internal CUCM/CMS/LDAP endpoints.
- For work `apt` behind a proxy:

```bash
cat << 'EOF' >> /etc/apt/apt.conf.d/99proxy
Acquire::http::Proxy "http://PROXY_HOST:PROXY_PORT";
Acquire::https::Proxy "http://PROXY_HOST:PROXY_PORT";
EOF

cat /etc/apt/apt.conf.d/99proxy
```

Set history to 10000 items:

```bash
sed -i 's/^HISTSIZE=.*/HISTSIZE=10000/' ~/.bashrc
sed -i 's/^HISTFILESIZE=.*/HISTFILESIZE=10000/' ~/.bashrc
grep -q 'HISTTIMEFORMAT' ~/.bashrc || printf 'export HISTTIMEFORMAT="%%F %%T "\nshopt -s histappend\nPROMPT_COMMAND="history -a; ${PROMPT_COMMAND}"\n' >> ~/.bashrc

source ~/.bashrc  # for immediate use without reconect
```

---

## 2. Install system packages

```bash
apt update && apt upgrade && apt install -y \
  autoconf automake btop build-essential ca-certificates cmake curl \
  ffmpeg git gnupg2 htop jq libavformat-dev libboost-all-dev \
  libcurl4-openssl-dev libedit-dev libglib2.0-dev libldns-dev \
  liblua5.3-dev libminiupnpc-dev libnatpmp-dev libopenblas-dev \
  libopus-dev libpcre2-dev libpcre3-dev libpq-dev libsndfile1-dev \
  libsox-fmt-all libspeex-dev libspeexdsp-dev libsqlite3-dev libssl-dev \
  libswscale-dev libtiff-dev libtool libtool-bin lsb-release mtr nasm \
  open-vm-tools pkg-config rsync software-properties-common sox unzip \
  uuid-dev vim wget yasm zlib1g-dev

lscpu | grep -oE 'avx512[a-z0-9_]*' | sort -u   # confirm the CPU supports AVX-512

```

---

## 3. Disks: NVMe for working data, archive volume

```bash
mkfs.ext4 -F -m 1 -L work /dev/sdb
mkfs.ext4 -F -m 1 -L records /dev/sdc
mkdir -p /mnt/nvme /srv/records

UUID_WORK=$(blkid -s UUID -o value /dev/sdb)
UUID_RECORDS=$(blkid -s UUID -o value /dev/sdc)

cp /etc/fstab /etc/fstab.bak

printf 'UUID=%s /mnt/nvme ext4 defaults,noatime,nofail 0 2\nUUID=%s /srv/records ext4 defaults,noatime,nofail 0 2\n' "$UUID_WORK" "$UUID_RECORDS" >> /etc/fstab

findmnt --verify    # verify fstab is valid

systemctl daemon-reload && mount -a
mkdir -p /mnt/nvme/pgdata /mnt/nvme/audio
chmod 755 /mnt/nvme /srv/records

```

---

## 4. PostgreSQL 18 + `pgvector`

Add the official PostgreSQL PGDG repository and install **PostgreSQL 18** with **`pgvector`**:

```bash
install -d /usr/share/postgresql-common/pgdg
curl -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc --fail \
  https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
  > /etc/apt/sources.list.d/pgdg.list
apt update && apt install -y postgresql-18 postgresql-18-pgvector

# Move the cluster to NVMe:
systemctl stop postgresql
chown -R postgres:postgres /mnt/nvme/pgdata && chmod 700 /mnt/nvme/pgdata
rsync -av /var/lib/postgresql/18/main/ /mnt/nvme/pgdata/
rm -rf /var/lib/postgresql/18/main
sed -i "s|^data_directory = .*|data_directory = '/mnt/nvme/pgdata'|" /etc/postgresql/18/main/postgresql.conf

# Tuning (sized for 2 dedicated cores):
cat <<'EOF' > /etc/postgresql/18/main/conf.d/99-siprec-tuning.conf
  # Memory (25-30 GB is taken by llama-server + whisper-server)
  shared_buffers = 8GB
  effective_cache_size = 16GB
  work_mem = 64MB
  maintenance_work_mem = 1GB
  # NVMe SSD
  random_page_cost = 1.1
  effective_io_concurrency = 200
  # WAL and autovacuum for heavy insert load (segments and queues)
  wal_buffers = 64MB
  max_wal_size = 4GB
  min_wal_size = 1GB
  checkpoint_completion_target = 0.9
  # Limit parallel workers (for 2 dedicated cores)
  max_worker_processes = 4
  max_parallel_workers = 2
  max_parallel_workers_per_gather = 1
EOF

# Systemd override with CPU pinning and a mount dependency:
mkdir -p /etc/systemd/system/postgresql@18-main.service.d

cat <<'EOF' > /etc/systemd/system/postgresql@18-main.service.d/override.conf
  [Unit]
  RequiresMountsFor=/mnt/nvme/pgdata
  [Service]
  CPUAffinity=0 1
EOF

systemctl daemon-reload
systemctl enable --now postgresql postgresql@18-main
sudo -u postgres psql -c "SHOW data_directory;"

```

---

## 5. Install Node.js 26 LTS via NVM

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
\. "$HOME/.nvm/nvm.sh"
nvm install 26
node -v
npm -v
ln -sf "$(command -v node)" /usr/local/bin/node
```

---

## 6. Directory layout and platform .env

Create directories for inference engines and neural network models:

```bash
mkdir -p /opt/ai-engines /opt/siprec-platform/models/{whisper,llama,sherpa}

cat <<'EOF' > /opt/siprec-platform/.env
  # === PostgreSQL 18 database ===
  PG_HOST=127.0.0.1
  PG_PORT=5432
  PG_DATABASE=siprec_db
  PG_USER=siprec_user
  PG_PASSWORD=siprec_user_password
  DATABASE_URL=postgresql://siprec_user:siprec_user_password@127.0.0.1:5432/siprec_db

  # === Storage and model directories ===
  WORK_AUDIO_DIR=/mnt/nvme/audio
  RECORDS_ARCHIVE_DIR=/srv/records
  SHERPA_MODELS_DIR=/opt/ai-models/sherpa
  SHERPA_SEGMENTATION_MODEL=/opt/ai-models/sherpa/pyannote-segmentation-3.0.onnx
  SHERPA_EMBEDDING_MODEL=/opt/ai-models/sherpa/wespeaker_en_voxceleb_resnet293_LM.onnx

  # === Whisper.cpp HTTP Server ===
  WHISPER_HOST=127.0.0.1
  WHISPER_PORT=8081
  WHISPER_MODEL_PATH=/opt/ai-models/whisper/ggml-large-v3-turbo.bin
  WHISPER_THREADS=14
  WHISPER_BEAM_SIZE=2
  WHISPER_LANGUAGE=auto
  WHISPER_VAD_MODEL_PATH=/opt/ai-engines/whisper.cpp/models/for-tests-silero-v6.2.0-ggml.bin

  # === Llama.cpp HTTP Server ===
  LLAMA_HOST=127.0.0.1
  LLAMA_PORT=8082
  LLAMA_MODEL_PATH=/opt/ai-models/llm/gemma-2-9b-it-Q4_K_M.gguf
  LLAMA_THREADS=14
  LLAMA_CTX_SIZE=16384
  LLAMA_PARALLEL=1

  # === SIPREC (Drachtio & FreeSWITCH) ===
  DRACHTIO_HOST=127.0.0.1
  DRACHTIO_PORT=9022
  DRACHTIO_SECRET=cymru


  FS_ESL_HOST=127.0.0.1
  FS_ESL_PORT=8021
  FS_ESL_PASSWORD=ClueCon
  FS_SIP_HOST=172.16.10.10

  # === CUCM 15 & CMS integrations ===
  CUCM_HOST=cucm_publisher.example.com
  CUCM_AXL_USER=axl_user
  CUCM_AXL_PASSWORD='axl_user_password'
  CUCM_AXL_VERSION=15.0
  CMS_HOST=cms_db_server@example.com
  CMS_API_USER=api_cms_user
  CMS_API_PASSWORD='api_cms_user_password'

  # === Active Directory (LDAPS 636) ===
  LDAP_URL=ldaps://dc.example.com:636
  LDAP_BASE_DN=DC=example,DC=com
  LDAP_BIND_DN=domain_user@example.com
  LDAP_BIND_PASSWORD='password_domain_user'

  JWT_SECRET=8b5a26f4c67b295f57432806bd290b2e72534005df057b07f5a95481ad1abb16

  # Daily mail
  SMTP_HOST=mail.example.com
  SMTP_PORT=25
  SMTP_SECURE=false
  SMTP_FROM=siprec-ai@example.com
  REPORT_EMAIL_TO=siprecadmin@example.com

  # External GPU WhisperX (NTLM SSO) -- optional
  EXTERNAL_ASR_URL=https://transcriber.ai.example.com
  EXTERNAL_ASR_USER=user_name
  EXTERNAL_ASR_PASSWORD='user_password'
  EXTERNAL_ASR_DOMAIN=EXAMPLE
  EXTERNAL_ASR_INSECURE_TLS=true
  EXTERNAL_ASR_MODEL=large-v3
  EXTERNAL_ASR_BATCH_SIZE=16
  EXTERNAL_ASR_PROXY=http://PROXY:3128
EOF

chmod 600 /opt/siprec-platform/.env
```
---
## 7. AI Layer: Whisper + Llama + Sherpa

### 7.1 Whisper.cpp (ASR HTTP Server with AVX-512 & Silero VAD)

```bash
cd /opt/ai-engines
git clone https://github.com/ggml-org/whisper.cpp.git
cd whisper.cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON \
  -DGGML_AVX512=ON -DGGML_AVX512_VBMI=ON -DGGML_AVX512_VNNI=ON \
  -DGGML_BLAS=ON -DGGML_BLAS_VENDOR=OpenBLAS
cmake --build build -j$(nproc) --config Release
bash ./models/download-ggml-model.sh large-v3 /opt/ai-models/whisper
```

### 7.2 Llama.cpp (Protocol & Translation HTTP Server)

```bash
cd /opt/ai-engines
git clone --depth=1 https://github.com/ggml-org/llama.cpp.git
cd llama.cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON \
  -DGGML_AVX512=ON -DGGML_AVX512_VBMI=ON -DGGML_AVX512_VNNI=ON \
  -DGGML_BLAS=ON -DGGML_BLAS_VENDOR=OpenBLAS -DLLAMA_BUILD_SERVER=ON -DLLAMA_CURL=OFF
cmake --build build --target llama-server -j$(nproc)

curl -fL -C - --retry 10 --retry-delay 5 --retry-all-errors \
  "https://huggingface.co/bartowski/gemma-2-9b-it-GGUF/resolve/main/gemma-2-9b-it-Q4_K_M.gguf" \
  -o /opt/ai-models/llm/gemma-2-9b-it-Q4_K_M.gguf

```

### 7.3 Sherpa-ONNX v1.12.28 (VAD, Diarization & Speaker Embeddings)

```bash
cd /opt/ai-models/sherpa
curl -fL -C - --retry 5 \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2" \
  -o sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
tar -xjf sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
mv sherpa-onnx-pyannote-segmentation-3-0/model.onnx /opt/ai-models/sherpa/pyannote-segmentation-3.0.onnx
rm -rf /opt/ai-models/sherpa/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 sherpa-onnx-pyannote-segmentation-3-0

curl -fL -C - --retry 5 \
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet293_LM.onnx" \
  -o /opt/ai-models/sherpa/wespeaker_en_voxceleb_resnet293_LM.onnx
```
---
## 8 Drachtio -- SIPREC SIP router
```bash
# Summary:
# - Listens on 5060 (udp/tcp) and 5061 (tls). The admin control channel is bound to 127.0.0.1 only.
# - The main SIP secret comes from .env (DRACHTIO_SECRET); the admin secret below is a placeholder — set a real one here and rotate it on any server where it has been exposed.
# - TLS: see the comment block inside the config — certificates must be installed before the service can serve sips:5061.
```

### 8.1 Install from source
```bash
cd /opt/ai-engines
git clone --depth=1 --recurse-submodules --branch=main https://github.com/drachtio/drachtio-server.git
cd drachtio-server
./bootstrap.sh
mkdir -p build && cd build
../configure CPPFLAGS="-DNDEBUG" --prefix=/usr/local
make -j$(nproc) && make install
mkdir -p /var/log/drachtio
```
### 8.2 Configure service
```bash
cat <<'EOF' > /etc/drachtio.conf.xml
<!-- /etc/drachtio.conf.xml -->
<drachtio>
  <!-- Admin control channel: localhost only. -->
  <admin port="9022" secret="cymru">127.0.0.1</admin>
  <sip>
    <contacts>
      <contact>sip:0.0.0.0:5060;transport=udp,tcp</contact>
      <contact>sips:0.0.0.0:5061;transport=tls</contact>
    </contacts>
    <tls>
      <key-file>/etc/ssl/private/server.key</key-file>
      <cert-file>/etc/ssl/certs/server.crt</cert-file>
      <chain-file>/etc/ssl/certs/ca-certificates.crt</chain-file>
    </tls>
    <spammers action="reject" tcp-keepalive="60" />
  </sip>
  <logging>
    <sofia-loglevel>3</sofia-loglevel>
    <loglevel>info</loglevel>
  </logging>
</drachtio>
EOF
```
### 8.3. TLS certificates
```bash
# TLS: Drachtio listens on sips:5061, it needs real certificates.
# Place these here:
#   /etc/ssl/private/server.key  — private key (chmod 600)
#   /etc/ssl/certs/server.crt    — server certificate
# The chain-file below is the system CA bundle. If the certificate is issued by a corporate CA, install the full issuing chain into the system trust store, copy every certificate of the chain (root CA — policy CA (if present) — issuing CA) as base-64 .crt files into:
#     /usr/local/share/ca-certificates/
#   then run:
#     update-ca-certificates
# For internal-only use, a self-signed pair works:
#   openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
#     -keyout /etc/ssl/private/server.key \
#     -out /etc/ssl/certs/server.crt \
#     -subj "/CN=server"
# CUCM must trust this certificate, otherwise the TLS handshake on 5061 will fail.
```

## 9. FreeSWITCH 1.10 -- SIOREC Recoreder

```bash
# Summary:
# - Build sofia-sip and spandsp first: FreeSWITCH links against both.
# - Build FreeSWITCH with a minimal modules set — everything else in this platform is handled by Drachtio + the Node worker, not FreeSWITCH.
# - `make samples` installs the stock conf tree; we immediately reset it to `conf/minimal` and layer our own files on top. This is done BEFORE the service starts, so nothing is ever written to a running config.
# - Runtime-tunable values (ESL port/password, module list) are generated from /opt/siprec-platform/.env at service start via gen-vars-env.sh.
# - TLS certs under conf/tls/ are self-signed and auto-generated byFreeSWITCH on first start — nothing to copy here.
```
### 9.1. Build sofia-sip (SIP stack, prerequisite)
```bash
cd /opt/ai-engines
git clone https://github.com/freeswitch/sofia-sip.git && cd sofia-sip
./bootstrap.sh && ./configure --prefix=/usr/local && make -j$(nproc) && make install && ldconfig
```
### 9.2. Build spandsp (DSP library, G.722, prerequisite)
```bash
cd /opt/ai-engines
git clone https://github.com/freeswitch/spandsp.git && cd spandsp
./bootstrap.sh && ./configure --prefix=/usr/local && make -j$(nproc) && make install && ldconfig
```
### 9.3. Build FreeSWITCH
```bash
cd /opt/ai-engines
git clone --depth=1 https://github.com/signalwire/freeswitch.git && cd freeswitch
./bootstrap.sh -j

# Only the modules this platform actually uses. Anything not listed here is NOT built — keep this list in sync with gen-vars-env.sh below.
cat <<'EOF' > modules.conf     # /opt/ai-engines/freeswitch/modules.conf
applications/mod_commands
applications/mod_dptools
applications/mod_spandsp
codecs/mod_g711
codecs/mod_opus
dialplans/mod_dialplan_xml
endpoints/mod_sofia
event_handlers/mod_event_socket
formats/mod_native_file
formats/mod_sndfile
formats/mod_tone_stream
loggers/mod_console
loggers/mod_logfile
EOF

./configure --prefix=/usr/local/freeswitch --enable-core-pgsql-support
make -j$(nproc)
make install
make samples          # stock conf tree — we reset it in step 4
/usr/local/freeswitch/bin/freeswitch -version

# RTP/SRTP audio landing directory (recordings from the dialplan go here)
mkdir -p /mnt/nvme/audio
```
### 9.4. Config: reset to minimal + canonical files (BEFORE first start)
```bash
# bootstrap-fs-conf.sh is idempotent: safe to re-run any time the service is stopped. It wipes the conf tree, restores conf/minimal, removes the external/IPv6 SIP profiles (external conflicts with Drachtio on 5060 and is not used), and writes the platform's canonical vars.xml, internal profile and dialplans — exactly as they exist on the reference server.

cat <<'EOF' > /usr/local/freeswitch/bin/bootstrap-fs-conf.sh
#!/usr/bin/env bash
set -euo pipefail

FS_CONF="/usr/local/freeswitch/etc/freeswitch"
MINIMAL="/opt/ai-engines/freeswitch/conf/minimal"

# Nuke the stock conf tree and start from conf/minimal.
rm -rf "${FS_CONF:?}"/*
cp -r "${MINIMAL}"/* "${FS_CONF}/"

# external (conflicts with Drachtio on 5060 and doesn't run anyway) and IPv6 — not needed
rm -f "${FS_CONF}/sip_profiles/external.xml" \
      "${FS_CONF}/sip_profiles/external/stub.xml" \
      "${FS_CONF}/sip_profiles/external-ipv6.xml" \
      "${FS_CONF}/sip_profiles/internal-ipv6.xml"
rmdir "${FS_CONF}/sip_profiles/external" 2>/dev/null || true

# vars.xml: codec order matches the live server; internal and external
# ports are both 5080 (only the internal profile exists, external is gone).
cat <<'XML' > "${FS_CONF}/vars.xml"
<include>
  <X-PRE-PROCESS cmd="set" data="global_codec_prefs=G722,PCMA,PCMU,G729,OPUS"/>
  <X-PRE-PROCESS cmd="set" data="rtp_secure_media=optional"/>
  <!-- NOTE: CHANGE THIS BEFORE USE -->
  <X-PRE-PROCESS cmd="set" data="xml_rpc_password=worksnot"/>
  <X-PRE-PROCESS cmd="set" data="internal_sip_port=5080"/>
  <X-PRE-PROCESS cmd="set" data="external_sip_port=5080"/>
</include>
XML

# internal profile: the single SIP listener. SIPREC traffic from Drachtio
# arrives here. auth-calls=false — the platform trusts the local network.
cat <<'XML' > "${FS_CONF}/sip_profiles/internal.xml"
<profile name="internal">
  <settings>
    <param name="auth-calls" value="false"/>
    <param name="auth-subscriptions" value="true"/>
    <param name="apply-nat-acl" value="nat.auto"/>
    <param name="debug" value="0"/>
    <param name="sip-trace" value="yes"/>
    <param name="dialplan" value="XML"/>
    <param name="context" value="public"/>
    <param name="codec-prefs" value="$${global_codec_prefs}"/>
    <param name="rtp-ip" value="$${local_ip_v4}"/>
    <param name="sip-ip" value="$${local_ip_v4}"/>
    <param name="ext-rtp-ip" value="auto-nat"/>
    <param name="ext-sip-ip" value="auto-nat"/>
    <param name="sip-port" value="$${internal_sip_port}"/>
  </settings>
</profile>
XML

# Public dialplan: the SIPREC ingest extension. Drachtio sends the INVITE
# with destination "siprec" and an X-Wav-Path header pointing at the
# recording file; the regex pins the path to /mnt/nvme/audio and only
# accepts sane characters — this is the path-traversal guard.
cat <<'XML' > "${FS_CONF}/dialplan/public.xml"
<include>
  <context name="public">
    <extension name="siprec_recording_ingest">
      <condition field="destination_number" expression="^siprec$">
        <condition field="${sip_h_X-Wav-Path}" expression="^/mnt/nvme/audio/[a-zA-Z0-9_.:-]+\.wav$">
          <action application="set" data="rtp_secure_media=optional"/>
          <action application="set" data="RECORD_MIN_SEC=0"/>
          <action application="set" data="RECORD_STEREO=true"/>
          <action application="set" data="absolute_codec_string=G722,PCMU,PCMA,OPUS"/>
          <action application="set" data="park_timeout=7200"/>
          <action application="answer"/>
          <action application="record_session" data="${sip_h_X-Wav-Path}"/>
          <action application="park"/>
        </condition>
      </condition>
    </extension>
    <X-PRE-PROCESS cmd="include" data="public/*.xml"/>
  </context>
</include>
XML

# Stub extensions for the include-globs above (keeps the trees consistent
# with the reference server).
cat <<'XML' > "${FS_CONF}/dialplan/public/00_stub.xml"
<include>
  <extension name="sample">
    <condition>
      <action application="info"/>
    </condition>
  </extension>
</include>
XML

cat <<'XML' > "${FS_CONF}/dialplan/default.xml"
<include>
  <context name="default">
    <extension name="sample">
      <condition>
        <action application="info"/>
      </condition>
    </extension>
  </context>
</include>
XML

# default/9999 — manual test target: park a channel and record at 16 kHz,
# for exercising the ASR pipeline without SIPREC.
cat <<'XML' > "${FS_CONF}/dialplan/default/01_siprec_park.xml"
<include>
  <extension name="siprec_recording_park">
    <condition field="destination_number" expression="^9999$">
      <action application="set" data="rtp_secure_media=optional"/>
      <action application="set" data="RECORD_STEREO=true"/>
      <action application="set" data="record_sample_rate=16000"/>
      <action application="answer"/>
      <action application="park"/>
    </condition>
  </extension>
</include>
XML

echo "Bootstrap done."
EOF

chmod 700 /usr/local/freeswitch/bin/bootstrap-fs-conf.sh

/usr/local/freeswitch/bin/bootstrap-fs-conf.sh
```
### 9.5. gen-vars-env.sh: ESL + module list generated from .env
```bash
# Runs as ExecStartPre on every service start. Writes only the two configs
# that depend on secrets/ports from /opt/siprec-platform/.env; everything
# else is owned by bootstrap-fs-conf.sh.

cat <<'EOF' > /usr/local/freeswitch/bin/gen-vars-env.sh
#!/usr/bin/env bash
set -euo pipefail

FS_CONF="/usr/local/freeswitch/etc/freeswitch"

cat <<XML > "${FS_CONF}/autoload_configs/modules.conf.xml"
<include>
  <configuration name="modules.conf" description="Modules">
    <modules>
      <load module="mod_console"/>
      <load module="mod_logfile"/>
      <load module="mod_event_socket"/>
      <load module="mod_sofia"/>
      <load module="mod_dialplan_xml"/>
      <load module="mod_commands"/>
      <load module="mod_dptools"/>
      <load module="mod_g711"/>
      <load module="mod_spandsp"/>
      <load module="mod_opus"/>
      <load module="mod_sndfile"/>
      <load module="mod_native_file"/>
      <load module="mod_tone_stream"/>
    </modules>
  </configuration>
</include>
XML

cat <<XML > "${FS_CONF}/autoload_configs/event_socket.conf.xml"
<include>
  <configuration name="event_socket.conf" description="Socket Client">
    <settings>
      <param name="nat-map" value="false"/>
      <param name="listen-ip" value="127.0.0.1"/>
      <param name="listen-port" value="${FS_ESL_PORT:-8021}"/>
      <param name="password" value="${FS_ESL_PASSWORD}"/>
    </settings>
  </configuration>
</include>
XML
EOF

chmod 700 /usr/local/freeswitch/bin/gen-vars-env.sh
```
### 9.6. systemd unit + first start
```bash
cat <<'EOF' > /etc/systemd/system/freeswitch.service
[Unit]
Description=FreeSWITCH Media Server (SIPREC Recorder)
After=network.target
RequiresMountsFor=/mnt/nvme/audio

[Service]
Type=simple
User=root
EnvironmentFile=/opt/siprec-platform/.env
CPUAffinity=0 1
ExecStartPre=/usr/local/freeswitch/bin/gen-vars-env.sh
ExecStart=/usr/local/freeswitch/bin/freeswitch -nc -nf -nonat
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now freeswitch
sleep 2
```
### 9.7 Smoke tests: ESL on 8021, SIP on 5080, profile up and sane.
```bash
ss -tlnp | grep -E '5080|8021'

ln -sf /usr/local/freeswitch/bin/fs_cli /usr/local/bin/fs_cli
fs_cli -x "status"
fs_cli -x "sofia status profile internal" | grep -iE 'codec|context|port'

```
## 10. Platform Code, Systemd Services & Timers
```bash
# All unit files below are verbatim from the reference server. The Node.js path `/root/.nvm/versions/node/v26.13.1/bin/node` matches nvm install 26 on the reference box — if your installed patch version differs, run nvm which 26 and adjust the path in the units.

#Real-time SIPREC ingestion, REST API, and Web UI services are pinned to CPU cores 0-1 (CPUAffinity=0-1), while heavy neural inference servers and post-call workers are isolated on CPU cores 2-15 (CPUAffinity=2-15) so AI processing never interrupts live RTP audio capture. (Adjust CPUAffinity according to your server's core count.)
```
### 10.1 Platform code: npm install & validator
```bash
mkdir -p /var/lib/siprec-platform/{work,archive}

# .env must already exist from section 6 — this step never overwrites it.
test -f /opt/siprec-platform/.env || { echo "ERROR: /opt/siprec-platform/.env missing (see section 6)"; exit 1; }

cd /opt/siprec-platform/backend && npm ci --omit=dev
cd /opt/siprec-platform/frontend && npm ci --omit=dev
cd /opt/siprec-platform/tools/audit && npm ci --omit=dev
cd /opt/siprec-platform/tools/mailsender && npm ci --omit=dev

```
### 10.2 AI & Telephony Services
```bash
cat << 'EOF' > /etc/systemd/system/whisper-server.service
[Unit]
Description=Whisper.cpp HTTP Server AVX-512
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/ai-engines/whisper.cpp
EnvironmentFile=/opt/siprec-platform/.env
CPUAffinity=2-15
ExecStart=/opt/ai-engines/whisper.cpp/build/bin/whisper-server \
  --model ${WHISPER_MODEL_PATH} \
  --host ${WHISPER_HOST} \
  --port ${WHISPER_PORT} \
  --threads ${WHISPER_THREADS} \
  --beam-size ${WHISPER_BEAM_SIZE} \
  --vad \
  --vad-model ${WHISPER_VAD_MODEL_PATH} \
  --suppress-nst \
  --language ${WHISPER_LANGUAGE} \
  --convert
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

cat << 'EOF' > /etc/systemd/system/llama-server.service
[Unit]
Description=Llama.cpp HTTP Server LLM backend
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/ai-engines/llama.cpp
EnvironmentFile=/opt/siprec-platform/.env
CPUAffinity=2-15
ExecStart=/opt/ai-engines/llama.cpp/build/bin/llama-server \
  --model ${LLAMA_MODEL_PATH} \
  --host ${LLAMA_HOST} \
  --port ${LLAMA_PORT} \
  --threads ${LLAMA_THREADS} \
  --ctx-size ${LLAMA_CTX_SIZE} \
  --parallel ${LLAMA_PARALLEL} \
  --flash-attn on \
  --cache-type-k q8_0 \
  --cache-type-v q8_0 \
  --no-ui \
  --cors-origins localhost
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

cat << 'EOF' > /etc/systemd/system/drachtio.service
[Unit]
Description=Drachtio SIP Server
After=network.target

[Service]
Type=simple
User=root
EnvironmentFile=/opt/siprec-platform/.env
CPUAffinity=0 1
ExecStart=/usr/local/bin/drachtio \
  -f /etc/drachtio.conf.xml \
  --port ${DRACHTIO_PORT} \
  --secret ${DRACHTIO_SECRET}
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
```
### 10.3 SIPREC AI Core Daemons
```bash
cat << 'EOF' > /etc/systemd/system/siprec-ingest.service
[Unit]
Description=SIPREC AI Ingestion Service (drachtio + FreeSWITCH ESL)
After=network.target postgresql@18-main.service drachtio.service freeswitch.service
Requires=postgresql@18-main.service drachtio.service freeswitch.service

[Service]
Type=simple
WorkingDirectory=/opt/siprec-platform/backend
Environment=ENV_FILE=/opt/siprec-platform/.env
ExecStart=ExecStart=/usr/local/bin/node /opt/siprec-platform/backend/modules/siprec/ingest.js
Restart=always
RestartSec=3
CPUAffinity=0-1

[Install]
WantedBy=multi-user.target
EOF

cat << 'EOF' > /etc/systemd/system/siprec-worker.service
[Unit]
Description=SIPREC AI Post-Call Worker (Sherpa-ONNX + Whisper + Llama)
After=network.target postgresql@18-main.service whisper-server.service llama-server.service
Requires=postgresql@18-main.service whisper-server.service llama-server.service

[Service]
Type=simple
WorkingDirectory=/opt/siprec-platform/backend
Environment=ENV_FILE=/opt/siprec-platform/.env
ExecStart=/usr/local/bin/node /opt/siprec-platform/backend/modules/worker/processor.js
Restart=always
RestartSec=5
CPUAffinity=2-15

[Install]
WantedBy=multi-user.target
EOF

cat << 'EOF' > /etc/systemd/system/siprec-api.service
[Unit]
Description=SIPREC AI REST API Server (Express)
After=network.target postgresql@18-main.service
Requires=postgresql@18-main.service

[Service]
Type=simple
WorkingDirectory=/opt/siprec-platform/backend
Environment=ENV_FILE=/opt/siprec-platform/.env
ExecStart=/usr/local/bin/node /opt/siprec-platform/backend/server.js
Restart=always
RestartSec=3
CPUAffinity=0-1

[Install]
WantedBy=multi-user.target
EOF

cat << 'EOF' > /etc/systemd/system/siprec-frontend.service
[Unit]
Description=SIPREC AI Web UI Server (Express + Eta + Vue 3)
After=network.target siprec-api.service
Wants=siprec-api.service

[Service]
Type=simple
WorkingDirectory=/opt/siprec-platform/frontend
Environment=ENV_FILE=/opt/siprec-platform/.env
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/node /opt/siprec-platform/frontend/server.js
Restart=always
RestartSec=3
CPUAffinity=0-1

[Install]
WantedBy=multi-user.target
EOF
```
### 10.4 Scheduled Maintenance & Sync Timers (Archive, CUCM Sync, Daily Digest)
```bash
cat << 'EOF' > /etc/systemd/system/siprec-archive.service
[Unit]
Description=SIPREC AI Records Archiver
After=network.target postgresql.service

[Service]
Type=oneshot
WorkingDirectory=/opt/siprec-platform/backend
ExecStart=/usr/local/bin/node /opt/siprec-platform/backend/modules/archive/runner.js
EOF

cat << 'EOF' > /etc/systemd/system/siprec-archive.timer
[Unit]
Description=Run Audio Archive & Retention Cleanup every 10 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=10min
Unit=siprec-archive.service

[Install]
WantedBy=timers.target
EOF

cat << 'EOF' > /etc/systemd/system/siprec-cucm-sync.service
[Unit]
Description=SIPREC AI CUCM 15 AXL Employee & Endpoints Sync
After=network.target postgresql@18-main.service

[Service]
Type=oneshot
WorkingDirectory=/opt/siprec-platform/backend
Environment=ENV_FILE=/opt/siprec-platform/.env
ExecStart=/usr/local/bin/node /opt/siprec-platform/backend/scripts/sync-cucm.js
CPUAffinity=0-1
EOF

cat << 'EOF' > /etc/systemd/system/siprec-cucm-sync.timer
[Unit]
Description=Run CUCM 15 AXL Sync every 30 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=30min
Unit=siprec-cucm-sync.service

[Install]
WantedBy=timers.target
EOF

cat << 'EOF' > /etc/systemd/system/siprec-digest.service
[Unit]
Description=SIPREC AI Daily Email Digest
After=network.target postgresql.service

[Service]
Type=oneshot
WorkingDirectory=/opt/siprec-platform/mailsender
ExecStart=/usr/local/bin/node /opt/siprec-platform/mailsender/sendDailyDigest.js
EOF

cat << 'EOF' > /etc/systemd/system/siprec-digest.timer
[Unit]
Description=Run SIPREC AI Daily Email Digest every morning at 08:30

[Timer]
OnCalendar=*-*-* 08:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
```
### 10.5 Start everything & smoke tests
```bash
systemctl daemon-reload
systemctl enable --now whisper-server llama-server drachtio \
  siprec-ingest siprec-worker siprec-api siprec-frontend \
  siprec-archive.timer siprec-cucm-sync.timer siprec-digest.timer
sleep 5

systemctl status whisper-server llama-server drachtio \
  siprec-ingest siprec-worker siprec-api siprec-frontend --no-pager

# Smoke tests: AI 8081/8082, SIP 5060/5061, admin 9022 (localhost only).
ss -tlnp | grep -E '8081|8082|5060|5061|9022'
```
