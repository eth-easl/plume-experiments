#!/bin/bash
set -euo pipefail

readonly base_dir="$HOME/data"
readonly download_parallelism=8

tpch_url() {
    local sf=$1
    echo "https://plume-exp-tpch.s3.eu-west-1.amazonaws.com/plume-tpch-sf${sf}"
}
tpcds_url() {
    local sf=$1
    echo "https://plume-exp-tpcds.s3.eu-west-1.amazonaws.com/plume-tpcds-sf${sf}"
}

download() {
    local target=$1
    local base_url=$2
    shift 2
    local pairs=("$@")

    echo "Fetching data from '$base_url' to '$target'..."
    mkdir -p "$target"
    (
        cd "$target"

        local -a urls=()
        for pair in "${pairs[@]}"; do
            local table="${pair%%=*}"
            local n="${pair#*=}"
            
            echo "Downloading ${table} into ${table}/..."
            mkdir -p "$table"

            if ! [[ "$n" =~ ^[0-9]+$ ]]; then
                echo "Warning: Invalid 'n' value ($n) for table ${table}. Skipping." >&2
                continue
            fi

            if (( n == 0 )); then
                # single file
                urls+=("${base_url}/${table}/${table}.parquet" "-o" "${table}/${table}.parquet")
            else
                # multiple files
                for (( i=1; i<=n; i++ )); do
                    local filename="${table}.${i}.parquet"
                    urls+=("${base_url}/${table}/${filename}" "-o" "${table}/${filename}")
                done
            fi
        done

        if (( ${#urls[@]} > 0 )); then
            curl -fsSL --retry 3 --retry-connrefused --parallel --parallel-max "$download_parallelism" "${urls[@]}"
        fi
    )

    echo "'$target' downloads completed successfully!"
}

# ----------
# TPC-H data 

# scale factor 1
download "${base_dir}/tpch1" "$(tpch_url "1")" \
    customer=0 lineitem=0 nation=0 orders=0 part=0 partsupp=0 region=0 supplier=0

# scale factor 10
download "${base_dir}/tpch10" "$(tpch_url "10")" \
    customer=0 lineitem=0 nation=0 orders=0 part=0 partsupp=0 region=0 supplier=0

# scale factor 30
# download "${base_dir}/tpch30" "$(tpch_url "30")" \
#     customer=0 lineitem=0 nation=0 orders=0 part=0 partsupp=0 region=0 supplier=0

# scale factor 100
# download "${base_dir}/tpch100" "$(tpch_url "100")" \
#     customer=0 lineitem=0 nation=0 orders=0 part=0 partsupp=0 region=0 supplier=0

# -----------
# TPC-DS data 

# scale factor 1
download "${base_dir}/tpcds1" "$(tpcds_url "1")" \
    call_center=0 catalog_page=0 catalog_returns=0 catalog_sales=0 \
    customer_address=0 customer_demographics=0 customer=0 date_dim=0 \
    dbgen_version=0 household_demographics=0 income_band=0 inventory=0 \
    item=0 promotion=0 reason=0 ship_mode=0 store_returns=0 store_sales=0 \
    store=0 time_dim=0 warehouse=0 web_page=0 web_returns=0 web_sales=0 web_site=0

# scale factor 10
download "${base_dir}/tpcds10" "$(tpcds_url "10")" \
    call_center=0 catalog_page=0 catalog_returns=0 catalog_sales=0 \
    customer_address=0 customer_demographics=0 customer=0 date_dim=0 \
    dbgen_version=0 household_demographics=0 income_band=0 inventory=0 \
    item=0 promotion=0 reason=0 ship_mode=0 store_returns=0 store_sales=0 \
    store=0 time_dim=0 warehouse=0 web_page=0 web_returns=0 web_sales=0 web_site=0

# scale factor 30
# download "${base_dir}/tpcds30" "$(tpcds_url "30")" \
#     call_center=0 catalog_page=0 catalog_returns=0 catalog_sales=0 \
#     customer_address=0 customer_demographics=0 customer=0 date_dim=0 \
#     dbgen_version=0 household_demographics=0 income_band=0 inventory=0 \
#     item=0 promotion=0 reason=0 ship_mode=0 store_returns=0 store_sales=0 \
#     store=0 time_dim=0 warehouse=0 web_page=0 web_returns=0 web_sales=0 web_site=0

# scale factor 100
# download "${base_dir}/tpcds100" "$(tpcds_url "100")" \
#     call_center=0 catalog_page=0 catalog_returns=0 catalog_sales=0 \
#     customer_address=0 customer_demographics=0 customer=0 date_dim=0 \
#     dbgen_version=0 household_demographics=0 income_band=0 inventory=0 \
#     item=0 promotion=0 reason=0 ship_mode=0 store_returns=0 store_sales=0 \
#     store=0 time_dim=0 warehouse=0 web_page=0 web_returns=0 web_sales=0 web_site=0

echo "All downloads completed successfully!"
