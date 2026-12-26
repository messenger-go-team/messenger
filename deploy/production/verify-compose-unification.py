"""Read-only proof of the split or unified Compose layout for #443."""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).absolute().parent.parent / "backup"))
import active_config  # noqa: E402

REVISION = "0bb01db2306223b0479f33ef9502f599d989fdff"
LEGACY_SHA = "e669213f7b4006214f64ea4ec7af5d166952cedd1e08ea2f9674742eb2d2d423"
OVERLAY_SHA = "e0f56f1969ef41d7c6a310fc8f4153723aee05e52c9220566eeaa6540338967f"
SOURCE_SHA = {
    "deploy/production/compose.yaml": "6817f40e25be47cf1e620f82cae7025ca8caa6429cfa944216bf90e813c196f2",
    "deploy/production/nginx.conf": "4402812783fee9b438f4113371ac32757379480b5a9d605de8f6bb79170fe75f",
    "deploy/nginx/snippets/acme-location.conf": "02e056848485f9b2521f50500b6af50285948eb59e57342a47ecb357e361aa0e",
    "deploy/nginx/snippets/attachment-upload.conf": "b037258a4e1221a70f7167943b4a3b262524bbf0f39d72faee80aeae6403ca4b",
    "deploy/nginx/snippets/auth-locations.conf": "0883f9630bd36d00d3ff69c2babee85328a42bd24e6641e916373c115e9310c8",
    "deploy/nginx/snippets/backends.conf": "a3295501ce94d59e64196bb28c46b1cdcd5ecb74abbab9baaf4770cab344ff7b",
    "deploy/nginx/snippets/public-locations.conf": "1a45ff7152d7c4e38dd79a5e24cc8297e50a85fc6883310c692f6b0d62b9d76c",
    "deploy/nginx/snippets/staging-rate-limit-server.conf": "399b764291bbf89c1fc73b24569f2947b6982b9334f0989bdd3580af31811fa9",
    "deploy/nginx/snippets/staging-rate-limit-zones.conf": "8c7c6f36bee7160a41bb186b74c57e3fd7afb2216328f8d76c7fda0deef918c4",
}
DIGESTS = {
    "postgres": "0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71",
    "redis": "5af80107c1eeecb484a2269b80a26d12bfa6521787da4663bd9f19f60a163483",
    "auth": "663d195e59b0c4c1ed0f7b7320e710c59560bdb30df79b3409f636db20438c04",
    "history": "e27e14bed5f170461c98304b396672bce7a3d38c2a20eef6077809206c69e8f9",
    "chat": "51e69221624e82f645beffd928dcbf9af6ec3a06f7e8e3188f9df311aa4ff625",
    "ingress": "7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae",
}
REPOSITORIES = {"postgres": "postgres", "redis": "redis:8-alpine", "ingress": "nginx:alpine",
                **{s: f"ghcr.io/messenger-go-team/messenger-{s}" for s in ("auth", "history", "chat")}}
REFS = {s: f"{REPOSITORIES[s]}@sha256:{d}" for s, d in DIGESTS.items()}
DATA = {"postgres", "redis"}
DB_VERSIONS = (("public.auth_schema_migrations", "3|f"), ("public.history_schema_migrations", "9|f"))
PROD = "messenger-production"
LABEL = "com.docker.compose."
LABEL_FIELDS = ("project", "service", "project.working_dir", "project.config_files",
                "project.environment_file", "config-hash", "version", "container-number", "oneoff")
# docker update does not change the Compose config-hash label. The observed
# containers have no per-container resource overrides and no restart retry cap.
HOST_RESOURCES = {
    **dict.fromkeys(("Memory", "MemoryReservation", "MemorySwap", "NanoCpus", "CpuShares", "CpuPeriod",
                     "CpuQuota", "CpuRealtimePeriod", "CpuRealtimeRuntime", "BlkioWeight"), 0),
    "CpusetCpus": "", "CpusetMems": "",
    **dict.fromkeys(("PidsLimit", "BlkioWeightDevice", "BlkioDeviceReadBps", "BlkioDeviceWriteBps",
                     "BlkioDeviceReadIOps", "BlkioDeviceWriteIOps", "OomKillDisable")),
}
RESTART = {"Name": "unless-stopped", "MaximumRetryCount": 0}
MUTABLE = ("RestartPolicy", *HOST_RESOURCES)
HEALTHCHECKED = {"postgres", "redis", "chat"}
READY_ENDPOINTS = (("auth", "1"), ("history", "1"), ("chat", "1"), ("chat", "2"))
CONTAINER_FIELDS = [
    "{{.Id}}", "{{.Name}}", "{{.Image}}", "{{.State.Status}}", "{{.State.Running}}",
    "{{.State.Paused}}", "{{.State.Restarting}}",
    # Compound Docker templates may use a map with no Health key.
    '{{with index .State "Health"}}{{index . "Status"}}{{else}}none{{end}}',
    "{{.State.StartedAt}}", "{{.RestartCount}}", "{{json .Mounts}}",
    "{{json .NetworkSettings.Networks}}", "{{json .HostConfig.PortBindings}}",
    "{{json .HostConfig.LogConfig}}",
]
INSPECT = "\t".join(
    CONTAINER_FIELDS +
    [f'{{{{index .Config.Labels "{LABEL + name}"}}}}' for name in LABEL_FIELDS] +
    [f'{{{{json (index .HostConfig "{name}")}}}}' for name in MUTABLE]
)
SHA = re.compile("[0-9a-f]{64}")
VERS = re.compile(r"v?2\.40\.3(?:\+[A-Za-z0-9._~+:-]{1,64})?")
NETWORKS = {s: {"default"} for s in DIGESTS} | {"chat": {"default", "chat-redis"}, "redis": {"chat-redis"}}


class Refused(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def checksum(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def trusted(path, *, directory=False, private=False):
    # Use the same path rules as #287. Do NOT resolve symlinks away before
    # verifying ownership and mode of the file and every ancestor.
    path = active_config.path_value(str(path.absolute()))
    active_config.protected(path, owners={0, os.geteuid()}, directory=directory, private=private)
    return path


def stamp(path):
    st = trusted(path).lstat()
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def fields(command, env):
    # Compose failures can quote an interpolated value. Never forward its stderr.
    response = subprocess.run(command, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=30, check=False)
    require(response.returncode == 0, "Docker or Compose verification command failed")
    return response.stdout.decode("utf-8").strip()


def services_hash(text):
    out = {}
    for line in text.splitlines():
        parts = line.split()
        require(len(parts) == 2 and parts[0] in DIGESTS and parts[0] not in out
                and SHA.fullmatch(parts[1]), "unexpected Compose config hash format")
        out[parts[0]] = parts[1]
    require(set(out) == set(DIGESTS), "expected exactly six Compose services")
    return out


def require_running(service, status, running, paused, restarting, health):
    # Docker considers a paused container Running=true. A stale health
    # status or an otherwise matching Compose label is not admission.
    require((status, running, paused, restarting) == ("running", "true", "false", "false"),
            f"{service}: container is not fully running")
    require(health == ("healthy" if service in HEALTHCHECKED else "none"),
            f"{service}: expected container health is not confirmed")


def verify_readiness(command, ingress, peers):
    # Probe every original service endpoint by its own inspected IPv4
    # address from the exact running ingress. A public route or a service
    # DNS name can reach only one healthy replica. Direct, bounded HTTP GET
    # avoids DNS, proxy settings and following any redirect. Only the HTTP
    # status is collected; the body and headers are not printed.
    require(set(peers) == set(READY_ENDPOINTS), "missing individual service readiness endpoints")
    try:
        addresses = {key: ipaddress.IPv4Address(peers[key]) for key in READY_ENDPOINTS}
    except (ValueError, TypeError):
        raise Refused("invalid individual service readiness endpoint") from None
    require(len(set(addresses.values())) == len(READY_ENDPOINTS)
            and all(not (addr.is_unspecified or addr.is_loopback or addr.is_multicast)
                    for addr in addresses.values()), "invalid individual service readiness endpoint")
    for service, number in READY_ENDPOINTS:
        direct_status(command, ingress, f"http://{addresses[service, number]}:8080/readyz",
                      "200", f"{service}-{number}")
    # Same 0bb01db inner health semantics as active_config: the root is
    # intentionally denied by the inner ingress. A 404 proves that the
    # Nginx worker actually answers, not merely that docker exec works.
    direct_status(command, ingress, "http://127.0.0.1:8080/", "404", "ingress")


def direct_status(command, ingress, url, expected, service):
    # curl is present in the pinned ingress image. Suppress body, curlrc,
    # proxies, credential forwarding and redirect following. URLs have only
    # locally validated numeric addresses and fixed HTTP paths.
    try:
        actual = command("exec", ingress, "/usr/bin/curl", "--disable", "--noproxy", "*",
                         "--proto", "=http", "--max-redirs", "0", "--connect-timeout", "2",
                         "--max-time", "5", "--silent", "--output", "/dev/null",
                         "--write-out", "%{http_code}", url)
    except (Refused, subprocess.SubprocessError):
        raise Refused(f"{service}: direct readiness not confirmed") from None
    require(actual == expected, f"{service}: direct readiness not confirmed")


def endpoint_alias_model(services):
    # Compose 2.40.3 createEndpointSettings/getAliases uses the container
    # name, service name and any aliases declared for that network. In the
    # pinned release there are no custom container names, links or explicit
    # IPAM/driver/priority settings. Do not silently generalize the guard
    # to an arbitrary future endpoint model.
    require(type(services) is dict and set(services) == set(DIGESTS),
            "unexpected endpoint service model")
    result = {}
    for service, model in services.items():
        require(model.get("container_name") in (None, "") and model.get("links") in (None, [])
                and model.get("external_links") in (None, []),
                f"{service}: unexpected endpoint declaration")
        networks = model.get("networks")
        require(type(networks) is dict and set(networks) == NETWORKS[service],
                f"{service}: unexpected endpoint network declaration")
        result[service] = {}
        for net, config in networks.items():
            require(config is None or (type(config) is dict and set(config) <= {"aliases"}),
                    f"{service}: unexpected explicit endpoint options in release")
            aliases = (config or {}).get("aliases", [])
            require(type(aliases) is list and all(type(alias) is str and alias for alias in aliases),
                    f"{service}: unexpected alias declaration")
            result[service][net] = frozenset(aliases)
    return result


def inspect_endpoints(project, service, number, actual, network_ids, model):
    expected = model[service]
    require(type(actual) is dict and
            {n: ep["NetworkID"] for n, ep in actual.items()} ==
            {project + "_" + n: network_ids[n] for n in expected},
            f"{service}: unexpected attached network")
    for net, configured_aliases in expected.items():
        endpoint = actual[project + "_" + net]
        aliases = endpoint.get("Aliases")
        required = {f"{project}-{service}-{number}", service} | configured_aliases
        require(type(aliases) is list and all(type(alias) is str and alias for alias in aliases)
                and set(aliases) == required, f"{service}: unexpected endpoint aliases")
        # No manual static IP/IPAM links, driver/interface options or gateway
        # priority are part of the accepted release. Docker API versions can
        # omit defaults or represent them as empty/null fields. IPAddress,
        # MAC, DNSNames and EndpointID are assigned runtime state, NOT pins.
        ipam = endpoint.get("IPAMConfig")
        require(ipam is None or (type(ipam) is dict and
                set(ipam) <= {"IPv4Address", "IPv6Address", "LinkLocalIPs"} and
                ipam.get("IPv4Address") in (None, "") and ipam.get("IPv6Address") in (None, "") and
                ipam.get("LinkLocalIPs") in (None, [])),
                f"{service}: unexpected explicit endpoint IPAM")
        require(endpoint.get("Links") in (None, []) and endpoint.get("DriverOpts") in (None, {}),
                f"{service}: unexpected endpoint links or driver options")
        priority = endpoint.get("GwPriority", 0)
        require(type(priority) is int and priority == 0,
                f"{service}: unexpected endpoint gateway priority")


def volume_hash(project, name, model):
    # Compose 2.40.3 VolumeHash fills in the default "local" driver before
    # SHA256(json.Marshal(VolumeConfig)). Our two named volumes have no opts.
    expected = {"name": project + "_" + name, "driver": "local"}
    require(name in {"postgres_data", "attachments_data"} and
            model in ({"name": expected["name"]}, expected),
            "unexpected canonical volume declaration")
    return hashlib.sha256(json.dumps(expected, separators=(",", ":")).encode("ascii")).hexdigest()


def inspect_volume(command, project, name, model):
    expected_hash = volume_hash(project, name, model)
    raw = command("volume", "inspect", "--format",
                  '{{.Name}}\t{{.Driver}}\t{{.CreatedAt}}\t{{.Mountpoint}}\t{{.Scope}}\t'
                  '{{json .Labels}}\t{{json .Options}}', project + "_" + name)
    cols = raw.split("\t")
    require(len(cols) == 7 and cols[:2] == [project + "_" + name, "local"] and all(cols[2:4])
            and cols[4] == "local", "unexpected existing data volume")
    labels = json.loads(cols[5])
    require(type(labels) is dict and labels.get(LABEL + "config-hash") == expected_hash,
            "existing data volume config hash differs from Compose")
    require(labels == {LABEL + "project": project, LABEL + "volume": name,
                       LABEL + "config-hash": expected_hash, LABEL + "version": "2.40.3"},
            "unexpected existing data volume provenance")
    require(json.loads(cols[6]) in ({}, None), "existing data volume driver options differ")
    return raw


def network_hash(project, name, model):
    # Compose 2.40.3 NetworkHash is SHA256(json.Marshal(NetworkConfig)).
    # compose-go v2.9.1 marshals the empty IPAM struct even with omitempty.
    # Limit the calculation to the two exact, simple network declarations
    # of 0bb01db rather than attempting to emulate arbitrary Go structs.
    expected = {"name": project + "_" + name, "ipam": {}}
    if name == "chat-redis":
        expected["internal"] = True
    # The intentionally noninterpolated config JSON omits empty IPAM.
    # Do not resolve the full secret-bearing Compose environment merely
    # to recover an empty struct for this known semantic hash.
    without_empty_ipam = {key: value for key, value in expected.items() if key != "ipam"}
    require(name in {"default", "chat-redis"} and model in (expected, without_empty_ipam),
            "unexpected canonical network declaration")
    return hashlib.sha256(json.dumps(expected, separators=(",", ":")).encode("ascii")).hexdigest()


def inspect_network(command, project, name, model):
    expected_hash = network_hash(project, name, model)
    raw = command("network", "inspect", "--format",
                  '{{.Id}}\t{{.Name}}\t{{.Driver}}\t{{.Scope}}\t{{.Internal}}\t'
                  '{{.Attachable}}\t{{.Ingress}}\t{{.EnableIPv4}}\t{{.EnableIPv6}}\t'
                  '{{json .Labels}}\t{{json .Options}}\t{{json .IPAM}}',
                  project + "_" + name)
    cols = raw.split("\t")
    require(len(cols) == 12 and SHA.fullmatch(cols[0]) and
            cols[1:9] == [project + "_" + name, "bridge", "local", str(name == "chat-redis").lower(),
                          "false", "false", "true", "false"],
            "unexpected existing project network")
    labels = json.loads(cols[9])
    require(type(labels) is dict and labels.get(LABEL + "config-hash") == expected_hash,
            "existing project network config hash differs from Compose")
    require(labels == {LABEL + "project": project, LABEL + "network": name,
                       LABEL + "config-hash": expected_hash, LABEL + "version": "2.40.3"},
            "unexpected existing project network provenance")
    # Docker Engine may materialize its implicit IPv4/IPv6 defaults in
    # driver options. The live flags were also checked above. A real MTU,
    # gateway or other driver override is never silently accepted.
    opts = json.loads(cols[10])
    default_opts = {"com.docker.network.enable_ipv4": "true", "com.docker.network.enable_ipv6": "false"}
    require(opts is None or (type(opts) is dict and set(opts) <= set(default_opts)
                             and all(value == default_opts[key] for key, value in opts.items())),
            "existing project network driver options differ")
    ipam = json.loads(cols[11])
    # The canonical config has no IPAM settings. Docker chooses a single
    # IPv4 subnet/gateway dynamically. Do not compare it to an empty
    # Compose struct or hardcode the automatically allocated address.
    require(type(ipam) is dict and set(ipam) == {"Driver", "Options", "Config"}
            and ipam["Driver"] == "default" and ipam["Options"] in ({}, None)
            and type(ipam["Config"]) is list and len(ipam["Config"]) == 1,
            "existing project network IPAM differs")
    pool = ipam["Config"][0]
    require(type(pool) is dict and {"Subnet", "Gateway"} <= set(pool)
            and set(pool) <= {"Subnet", "IPRange", "Gateway", "AuxiliaryAddresses"}
            and pool.get("IPRange", "") == "" and pool.get("AuxiliaryAddresses") in (None, {}),
            "existing project network IPAM pool differs")
    try:
        subnet = ipaddress.IPv4Network(pool["Subnet"])
        gateway = ipaddress.IPv4Address(pool["Gateway"])
        require(gateway in subnet and gateway not in (subnet.network_address, subnet.broadcast_address),
                "existing project network IPAM gateway differs")
    except (ValueError, TypeError):
        raise Refused("existing project network IPAM is not ordinary IPv4") from None
    return cols[0], raw


def ingress_bytes(command, cid):
    # The same bind path can refer to an older inode inside a container.
    # Inspect only the expected files' digests, never full nginx -T/contents.
    snippets = "/etc/nginx/messenger/snippets"
    expected = {
        "/etc/nginx/nginx.conf": SOURCE_SHA["deploy/production/nginx.conf"],
        **{f"{snippets}/{Path(path).name}": digest for path, digest in SOURCE_SHA.items()
           if path.startswith("deploy/nginx/snippets/")},
    }
    script = r'''
dir=/etc/nginx/messenger/snippets
for path in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    known=no
    for allowed; do
        if [ "$path" = "$allowed" ]; then known=yes; break; fi
    done
    [ "$known" = yes ] || exit 78
done
for path; do
    [ -f "$path" ] && [ ! -L "$path" ] || exit 78
done
exec sha256sum "$@"
'''
    out = command("exec", cid, "sh", "-ec", script, "sh", *expected)
    found = {}
    for line in out.splitlines():
        pair = line.split(maxsplit=1)
        require(len(pair) == 2 and pair[1] in expected and pair[1] not in found
                and SHA.fullmatch(pair[0]), "invalid mounted ingress file evidence")
        found[pair[1]] = pair[0]
    require(found == expected, "mounted ingress configuration differs from the accepted release")


def verify(args, run=fields):
    project = args.project
    source = trusted(args.release_source, directory=True)
    old = trusted(args.legacy_file)
    secrets = trusted(args.secrets, private=True)
    images = trusted(args.images)
    overlay = trusted(Path(__file__).with_name("compose.unify-0bb01db.yaml"))
    base = source / "deploy/production/compose.yaml"
    main = source / "deploy/production/nginx.conf"
    snippets = source / "deploy/nginx/snippets"
    require(old.name == "compose.yaml" and old.parent != base.parent, "expected separate split Compose sources")
    require("," not in str(source) + str(old) + str(secrets) + str(images) + str(overlay),
            "unsupported comma in a Compose provenance path")
    require(project == PROD or re.fullmatch(r"messenger443-[a-f0-9]{12}", project), "unexpected project name")
    require(not args.legacy_sha or project != PROD, "production legacy source digest cannot be overridden")
    tracked = tuple(source / p for p in SOURCE_SHA) + (old, secrets, images, overlay)
    before = {p: stamp(p) for p in tracked}
    require({p.name for p in snippets.iterdir()} ==
            {Path(p).name for p in SOURCE_SHA if p.startswith("deploy/nginx/snippets/")},
            "release snippets directory differs from the accepted release")
    for item, digest in SOURCE_SHA.items():
        require(checksum(source / item) == digest, "release Compose or ingress source differs from 0bb01db")
    require(checksum(old) == (args.legacy_sha or LEGACY_SHA), "unexpected legacy Compose source digest")
    require(checksum(overlay) == OVERLAY_SHA, "unexpected unification override digest")

    for path in (base, overlay):
        data = active_config.private_bytes(path, owners={0, os.geteuid()}, limit=active_config.MAX_FILE)
        require(not active_config.UNSUPPORTED_COMPOSE.search(data) and all(
                    key.decode("ascii") in active_config.APPROVED_INTERPOLATIONS
                    for key in active_config.INTERPOLATION.findall(data)),
                "canonical Compose would fail backup source verification")

    # A fixture can use its own local daemon; production must use this account's private daemon.
    socket = args.socket or Path(f"/run/user/{os.getuid()}/docker.sock")
    require(project != PROD or args.socket is None, "production Docker socket cannot be overridden")
    require(project != PROD or pwd.getpwuid(os.geteuid()).pw_name == PROD,
            "production verification requires the rootless service account")
    require(socket.is_absolute() and stat.S_ISSOCK(socket.stat().st_mode), "expected a local Docker socket")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(Path.home()),
           "LC_ALL": "C", "DOCKER_HOST": "unix://" + str(socket)}
    docker = [args.docker]
    compose = [str(args.compose_bin)] if args.compose_bin else docker + ["compose"]
    require(project != PROD or args.compose_bin is None, "production Compose binary cannot be overridden")
    require(VERS.fullmatch(run(compose + ["version", "--short"], env)), "Compose must match 2.40.3 provenance")

    def command(*a):
        return run(docker + list(a), env)

    if project == PROD:
        version, security = command("info", "--format", "{{.ServerVersion}}\t{{json .SecurityOptions}}").split("\t")
        require(version == "29.10.0" and "name=rootless" in json.loads(security),
                "production expects the inventoried Docker Engine 29.10.0 rootless")

    def dc(config, *argv):
        cmd = compose + ["-p", project, "--project-directory", str(config[0].parent),
                         "--env-file", str(secrets), "--env-file", str(images)]
        for p in config:
            cmd += ["-f", str(p)]
        return run(cmd + list(argv), env)

    configs = {"old": (old,), "old-pinned": (old, overlay), "base": (base,), "unified": (base, overlay)}
    hashes = {name: services_hash(dc(spec, "config", "--hash", "*")) for name, spec in configs.items()}
    for service in DIGESTS:
        compare = "old-pinned" if service in DATA else "base"
        require(hashes["unified"][service] == hashes[compare][service],
                f"{service}: unified effective service would change")
    # Service hashes alone do not include top-level resource definitions.
    def resources(spec):
        cfg = json.loads(dc(spec, "config", "--no-interpolate", "--no-env-resolution", "--format", "json"))
        return cfg["name"], cfg["volumes"], cfg["networks"], endpoint_alias_model(cfg["services"])
    canonical_name, canonical_vols, canonical_nets, canonical_endpoints = resources(configs["unified"])
    live_app_name, live_app_vols, live_app_nets, live_app_endpoints = resources(configs["base"])
    old_name, old_vols, old_nets, old_endpoints = resources(configs["old-pinned"])
    _, _, _, split_endpoints = resources(configs["old"])
    require(canonical_endpoints == live_app_endpoints == old_endpoints == split_endpoints,
            "unified endpoint alias definitions would change")
    # The previously deployed data Compose predates attachments. Its
    # PostgreSQL volume must match, not its complete set of declarations.
    require(canonical_name == live_app_name == old_name == project
            and canonical_nets == live_app_nets == old_nets
            and canonical_vols == live_app_vols
            and set(canonical_vols) == {"postgres_data", "attachments_data"}
            and old_vols == {"postgres_data": canonical_vols["postgres_data"]},
            "unified volume or network definitions would change")
    refs = dict(REFS)
    if project != PROD:
        # Docker save/load preserves these OCI IDs, but not registry aliases.
        refs.update({s: "sha256:" + DIGESTS[s] for s in ("auth", "history", "chat")})
    require(set(dc(configs["unified"], "config", "--images").splitlines()) == set(refs.values()),
            "canonical image references differ from the accepted release")
    for service, ref in refs.items():
        template = "{{.Id}} {{.Os}}/{{.Architecture}}"
        if service in ("auth", "history", "chat"):
            template += ' {{index .Config.Labels "org.opencontainers.image.revision"}}'
        image = command("image", "inspect", "--format", template, ref).split()
        require(image[:2] == ["sha256:" + DIGESTS[service], "linux/amd64"],
                f"{service}: exact local image is missing")
        if service in ("auth", "history", "chat"):
            require(image[2:] == [REVISION], f"{service}: unexpected OCI revision")

    volume_ids = {name: inspect_volume(command, project, name, model)
                  for name, model in canonical_vols.items()}

    require(set(canonical_nets) == {"default", "chat-redis"}, "unexpected canonical networks")
    network_snapshot = {name: inspect_network(command, project, name, model)
                        for name, model in canonical_nets.items()}
    network_ids = {name: identity for name, (identity, _raw) in network_snapshot.items()}

    expected = {(service, str(i)) for service in DIGESTS for i in range(1, 3 if service == "chat" else 2)}
    def ids_now():
        out = command("ps", "-aq", "--no-trunc", "--filter", "label=" + LABEL + "project=" + project)
        return tuple(sorted(out.splitlines()))

    ids = ids_now()
    require(len(ids) == len(expected) and all(SHA.fullmatch(i) for i in ids), "unexpected project container inventory")
    snapshot = command("inspect", "--type", "container", "--format", INSPECT, *ids)
    pg_id = inner_id = None
    readiness_peers = {}
    default_pool = json.loads(network_snapshot["default"][1].split("\t")[-1])["Config"][0]
    default_subnet = ipaddress.IPv4Network(default_pool["Subnet"])
    default_gateway = ipaddress.IPv4Address(default_pool["Gateway"])
    for line in snapshot.splitlines():
        cols = line.split("\t")
        nfields = len(CONTAINER_FIELDS)
        nlabels = nfields + len(LABEL_FIELDS)
        require(len(cols) == nlabels + len(MUTABLE), "unexpected container provenance response")
        cid, name, image, status, live, paused, restarting, health, started, restarts, mounts, networks, ports, logging = cols[:nfields]
        proj, service, work, files, env_files, digest, version, number, once = cols[nfields:nlabels]
        settings = dict(zip(MUTABLE, map(json.loads, cols[nlabels:]), strict=True))
        key = (service, number)
        require(key in expected and cid in ids and name == f"/{project}-{service}-{number}"
                and image == "sha256:" + DIGESTS[service] and proj == project
                and once == "False" and VERS.fullmatch(version), "unexpected running container identity")
        require_running(service, status, live, paused, restarting, health)
        require(bool(started) and restarts.isdecimal(), "invalid container generation metadata")
        expected.remove(key)
        require(settings.pop("RestartPolicy") == RESTART,
                f"{service}: live restart policy differs from inventory")
        require(settings == HOST_RESOURCES, f"{service}: live resource limits differ from inventory")
        layout = "unified" if args.phase == "unified" else "base"
        if service in DATA and args.phase != "unified":
            layout = "old" if args.phase == "split" else "old-pinned"
        spec = configs[layout]
        labelled_env = (secrets,) if layout == "old" else (secrets, images)
        require((work, files, env_files, digest) ==
                (str(spec[0].parent), ",".join(map(str, spec)), ",".join(map(str, labelled_env)),
                 hashes[layout][service]), f"{service}: inconsistent live Compose source or hash")
        actual_networks = json.loads(networks)
        inspect_endpoints(project, service, number, actual_networks, network_ids, canonical_endpoints)
        if key in READY_ENDPOINTS:
            addr = ipaddress.IPv4Address(actual_networks[project + "_default"]["IPAddress"])
            require(addr in default_subnet and
                    addr not in (default_subnet.network_address, default_subnet.broadcast_address, default_gateway),
                    f"{service}: readiness address is not on the accepted network")
            readiness_peers[key] = str(addr)
        expected_mount = []
        if service == "postgres":
            pg_id = cid
            expected_mount = [("volume", project + "_postgres_data", "/var/lib/postgresql", True)]
        elif service == "history":
            expected_mount = [("volume", project + "_attachments_data", "/var/lib/messenger/attachments", True)]
        elif service == "ingress":
            inner_id = cid
            expected_mount = [("bind", str(main), "/etc/nginx/nginx.conf", False),
                              ("bind", str(snippets), "/etc/nginx/messenger/snippets", False)]
        actual_mount = [(m["Type"], m.get("Name") if m["Type"] == "volume" else m["Source"],
                         m["Destination"], m["RW"]) for m in json.loads(mounts)]
        require(sorted(actual_mount) == sorted(expected_mount), f"{service}: unexpected mount identity")
        port = {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18081"}]} if service == "ingress" else {}
        require((json.loads(ports) or {}) == port, f"{service}: unexpected published port")
        opts = {} if service in DATA else {"max-size": "10m", "max-file": "3"}
        require(json.loads(logging) == {"Type": "json-file", "Config": opts},
                f"{service}: actual logging differs from inventory")
    require(not expected and pg_id and inner_id, "missing running container")
    ingress_bytes(command, inner_id)
    for table, version in DB_VERSIONS:
        actual = command("exec", pg_id, "psql", "-XAt", "-U", "postgres", "-d", "messenger_production",
                         "-v", "ON_ERROR_STOP=1", "-c", f"SELECT version, dirty FROM {table}")
        require(actual == version, "unexpected database schema or dirty migration state")
    verify_readiness(command, inner_id, readiness_peers)
    require(ids_now() == ids and command("inspect", "--type", "container", "--format", INSPECT, *ids) == snapshot and
            {p: stamp(p) for p in tracked} == before, "live snapshot drifted during verification")
    ingress_bytes(command, inner_id)
    require({name: inspect_volume(command, project, name, model)
             for name, model in canonical_vols.items()} == volume_ids,
            "live volume snapshot drifted during verification")
    require({name: inspect_network(command, project, name, model)
             for name, model in canonical_nets.items()} == network_snapshot,
            "live network snapshot drifted during verification")
    return hashlib.sha256(json.dumps((volume_ids, network_snapshot), sort_keys=True).encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("split", "unified", "rollback"))
    parser.add_argument("--release-source", type=Path, required=True)
    parser.add_argument("--legacy-file", type=Path, required=True)
    parser.add_argument("--secrets", type=Path, required=True)
    parser.add_argument("--images", type=Path, required=True)
    parser.add_argument("--project", default=PROD)
    parser.add_argument("--docker", default="docker")
    parser.add_argument("--socket", type=Path, help="isolated fixture only")
    parser.add_argument("--compose-bin", type=Path, help="isolated fixture only")
    parser.add_argument("--legacy-sha", help="isolated fixture only")
    parser.add_argument("--expect-resources", help="preflight resource fingerprint, required after transition")
    args = parser.parse_args()
    try:
        require(args.phase == "split" or bool(args.expect_resources and SHA.fullmatch(args.expect_resources)),
                "pass the verified preflight resource fingerprint")
        actual = verify(args)
        require(not args.expect_resources or args.expect_resources == actual,
                "original volumes or networks did not survive")
    except (Refused, active_config.ConfigError) as e:
        sys.exit(f"Compose unification: {e}")
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        sys.exit("Compose unification: state could not be verified")
    print(actual)


if __name__ == "__main__":
    main()
