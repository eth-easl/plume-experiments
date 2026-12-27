import argparse
from commons.util import get_remotes, common_remote_setup, APT, APT_WAIT
from commons.dandelion import *

# configuration
RPATH_PLUME            = "~/plume"
RPATH_PLUME_FUNCTIONS  = "~/plume_functions"
RPATH_CFG_PLUME_SINGLE = "~/cfg_plume_single.json"
RPATH_CFG_PLUME_MULTI  = "~/cfg_plume_multi.json"
RPATH_START_SCRIPT     = "~/start_dandelion_plume.sh"
RPATH_DSDK             = "~/dandelionSDK"
RPATH_DSDK_BUILD       = f"{RPATH_DSDK}/build_kvm"
RPATH_DSDK_INSTALL     = f"{RPATH_DSDK_BUILD}/dandelion_sdk"
DANDELION_SYSTEM_CORES = 6


# basic setup
parser = argparse.ArgumentParser(description="Setup plume on remote targets.")
parser.add_argument("targets", nargs='+', type=str)
parser.add_argument("-t", "--token", type=str)
parser.add_argument("-b", "--branch", type=str)
parser.add_argument("--aws", action="store_true")
parser.add_argument("--install-functions", action="store_true")
parser.add_argument("--build-functions", action="store_true")
parser.add_argument("--dsdk-branch", type=str, help="build the Dandelion SDK from source on this branch and use it to build the functions (requires --build-functions)")
parser.add_argument("--install-client", action="store_true")
parser.add_argument("--build-client", action="store_true")
parser.add_argument("--clone-with-http", action="store_true")
parser.add_argument("--local-ssh-key", type=str)
parser.add_argument("--git-user", type=str)
parser.add_argument("--git-email", type=str)
args = parser.parse_args()

if not args.clone_with_http and not args.local_ssh_key:
    print("Either clone with http by using '--clone-with-http' or supply a ssh key path using '--local-ssh-key <path>'!")
    exit(1)

config = {}
if args.local_ssh_key:
    config["sshKeyPath"] = args.local_ssh_key
if args.git_user:
    config["gitUser"] = args.git_user
if args.git_email:
    config["gitEmail"] = args.git_email

if args.token: 
    remotes = get_remotes(ssh_key_path=args.token, targets=args.targets)
else: 
    remotes = get_remotes(targets=args.targets)
common_remote_setup(remotes, config)


# > aws only
if args.aws:
    remotes.exec_cmds(
        [APT_WAIT,
         f"{APT} update",
         f"{APT} install -y make build-essential unzip libssl-dev"],
        msg="Installing basic build tools..."
    )


# plume clone and basic setup
plume_url = "https://github.com/eth-easl/plume.git" if args.clone_with_http else "git@github.com:eth-easl/plume.git"
remotes.exec_cmds(
    [f"sed -i '/^case \$- in/,/^esac/ s/^[[:space:]]*\([^#[:space:]]\)/#\1/' ~/.bashrc", # -> allows non interactive shells to load the .bashrc on cloudlab nodes
     f"git clone {plume_url} {RPATH_PLUME}"], 
    condition=f"[ ! -d {RPATH_PLUME} ]", 
    msg="Cloning plume repository...")

if not args.branch is None and args.branch != "":
    remotes.exec_cmds(
        [f"cd {RPATH_PLUME}",
        f"git checkout {args.branch}"],
        msg=f"Checking out user specified branch {args.branch}")


# install functions/client
if args.install_functions:
    release_url = "https://github.com/eth-easl/plume/releases/download/latest-main"
    remotes.exec_cmds(
        ['mkdir -p ~/plume_functions',
         'cd ~/plume_functions',
         f'wget --continue --quiet {release_url}/plume_stage',
         f'wget --continue --quiet {release_url}/plume_pq_prepare',
         f'wget --continue --quiet {release_url}/plume_pq_stage',
         f'wget --continue --quiet {release_url}/plume_csv_prepare',
         f'wget --continue --quiet {release_url}/plume_csv_stage',
         f'wget --continue --quiet {release_url}/plume_df_combine'],
        msg="Installing functions...")

if args.install_client:
    release_url = "https://github.com/eth-easl/plume/releases/download/latest-main"
    remotes.exec_cmds(
        ['mkdir -p ~/plume_bin',
         'cd ~/plume_bin',
         f'wget --continue --quiet {release_url}/plume',
         f'wget --continue --quiet {release_url}/plume_bench',
         f'wget --continue --quiet {release_url}/plume_export',
         'chmod +x plume plume_bench plume_export'],
        msg="Installing client...")


# build functions/client
if args.build_functions or args.build_client:
    # prepare/repair the node for setup_cloudlab.sh (independent of the plume branch's version of it):
    # - it moves cmake's share/ into ~/.local/share without creating that folder first
    # - an interrupted run leaves cmake binaries without their modules (later runs then skip
    #   the cmake install since 'cmake' is found) and stale download/build folders
    remotes.exec_cmds(
        ["mkdir -p ~/.local/bin ~/.local/share",
         "if [ -x ~/.local/bin/cmake ] && ! ls -d ~/.local/share/cmake-* >/dev/null 2>&1; then "
         "rm -f ~/.local/bin/cmake ~/.local/bin/cmake-gui ~/.local/bin/ctest ~/.local/bin/cpack ~/.local/bin/ccmake; fi",
         "rm -rf ~/cmake_bin ~/cmake_bin.tar.gz ~/libprotobuf ~/libprotobuf.tar.gz ~/openssl ~/openssl.tar.gz"],
        msg="Preparing node for building tools installation...")
    remotes.exec_cmds(
        [f"{RPATH_PLUME}/scripts/setup_cloudlab.sh"],
        msg="Installing building tools...")

build_dsdk = args.build_functions and args.dsdk_branch
if args.dsdk_branch and not args.build_functions:
    print("Ignoring '--dsdk-branch' since the functions are not built ('--build-functions' not set).")

# build the dandelion sdk from source (same configuration as the sdk's release CI: kvm, Release, newlib)
# skipped together with the function build if the functions directory already exists, and
# skipped if the sdk was already built completely from the checked out commit (marker file)
functions_missing = f"[ ! -d {RPATH_PLUME_FUNCTIONS} ]"
if build_dsdk:
    dsdk_url = "https://github.com/eth-easl/dandelionSDK.git" if args.clone_with_http else "git@github.com:eth-easl/dandelionSDK.git"
    dsdk_marker = f"{RPATH_DSDK_BUILD}/.complete"
    remotes.exec_cmds(
        [f"git clone {dsdk_url} {RPATH_DSDK}"],
        condition=f"{functions_missing} && [ ! -d {RPATH_DSDK} ]",
        msg="Cloning dandelion sdk...")
    remotes.exec_cmds(
        [f"cd {RPATH_DSDK}",
         "git fetch origin",
         f"git checkout {args.dsdk_branch}",
         f"git pull --ff-only origin {args.dsdk_branch}"],
        condition=functions_missing,
        msg=f"Checking out dandelion sdk branch {args.dsdk_branch}...")
    remotes.exec_cmds(
        [f"cd {RPATH_DSDK}",
         "./scripts/install_buildtools.sh"],
        condition=f"{functions_missing} && ! (autoconf --version 2>/dev/null | head -n1 | grep -q 2.69)",
        msg="Installing dandelion sdk build tools (autoconf 2.69)...")
    remotes.exec_cmds(
        [f"cd {RPATH_DSDK}",
         f"rm -rf {RPATH_DSDK_BUILD}",
         f"cmake -B {RPATH_DSDK_BUILD} -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ "
         "-DDANDELION_PLATFORM=kvm -DNEWLIB=ON -DCMAKE_BUILD_TYPE=Release",
         f"cmake --build {RPATH_DSDK_BUILD} -j\\$(nproc)",
         f"cmake --install {RPATH_DSDK_BUILD}",
         f"{RPATH_DSDK_INSTALL}/create-compiler.sh -c clang",
         f"git rev-parse HEAD > {dsdk_marker}"],
        condition=f"{functions_missing} && ! (git -C {RPATH_DSDK} rev-parse HEAD | cmp -s - {dsdk_marker})",
        msg="Building dandelion sdk from source...")

if args.build_functions:
    build_dandelion_cmd = "./scripts/build_dandelion.sh" # TODO: add -t skylake-avx512
    if build_dsdk:
        build_dandelion_cmd += f" -c {RPATH_DSDK_INSTALL}"
    # the functions directory is only created once the build succeeded, since its existence
    # marks the functions as done; build_dandelion.sh refuses to reuse a leftover build folder
    remotes.exec_cmds(
        [f"cd {RPATH_PLUME}",
         "rm -rf build_dandelion",
         build_dandelion_cmd,
         f"mkdir -p {RPATH_PLUME_FUNCTIONS}",
         f"cp {RPATH_PLUME}/build_dandelion/functions/plume_* {RPATH_PLUME_FUNCTIONS}/"],
        condition=functions_missing,
        msg="Building and installing plume functions...")
    
if args.build_client:
    # plume_bench links zlib (static archive from zlib1g-dev), which fresh cloudlab images lack
    remotes.exec_cmds(
        [APT_WAIT,
         f"{APT} update",
         f"{APT} install -y zlib1g-dev"],
        condition="! dpkg -s zlib1g-dev >/dev/null 2>&1",
        msg="Installing zlib development files...")
    remotes.exec_cmds(
        [f"cd {RPATH_PLUME}",
         "./scripts/setup_duckdb.sh",
         "cd build",
         "mkdir -p plume",
         "cd plume",
         "cmake ../.. -GNinja -DPLUME_BUILD_FUNCTIONS=OFF -DPLUME_BUILD_BENCHMARKS=ON",
         "ninja"],
        msg="Building plume client...")


# create dandelion configurations
if args.build_functions or args.install_functions:
    path_preload_cfg = f"{RPATH_PLUME}/dandelion/preload_cfg_plume.json"
    remotes.write_file_content(gen_start_script([RPATH_CFG_PLUME_MULTI, RPATH_CFG_PLUME_SINGLE]), RPATH_START_SCRIPT)
    remotes.write_file_content(gen_cfg_single(path_preload_cfg, DANDELION_SYSTEM_CORES), RPATH_CFG_PLUME_SINGLE)
    for i, t in enumerate(remotes.targets):
        mask = [False]*len(remotes.targets)
        mask[i] = True
        if i == 0:
            cfg = gen_cfg_master(path_preload_cfg, i, DANDELION_SYSTEM_CORES)
        else:
            cfg = gen_cfg_worker(path_preload_cfg, i, DANDELION_SYSTEM_CORES)
        remotes.write_file_content(cfg, RPATH_CFG_PLUME_MULTI, mask=mask)

    remotes.exec_cmds(
        [f"chmod +x {RPATH_START_SCRIPT}"],
        msg="Making dandelion start script executable...")

    remotes.exec_cmd(
        f"sed -i 's/<dandelion_url>/localhost/g' {RPATH_PLUME}/benchmarks/tpch/config/*",
        mask=([True] + [False]*(len(remotes.targets) - 1)),
        msg="Setting <dandelion_url> to localhost in configs on client node..."
    )
