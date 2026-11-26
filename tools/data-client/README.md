# Local Data Client

## Setup

```
# fetch the tpch data from s3
<plume-experiments-repo>/experiments/setup/bash/fetch_s3_data.sh

# install go
<plume-experiments-repo>/experiments/setup/bash/install_go.sh
```

## Execute

```
cd data-client
# assuming the data is stored under `$HOME/data`
go run main.go --config=config_default.json --storagePath=$HOME/data
```

## Per-file metrics

Similar to `tracePath`, per-file metrics are only collected if a `metricsPath` is set in the config:

```json
"metricsPath": "metrics/metrics.csv"
```

For each file, the client counts GET requests, HEAD requests and bytes sent (the response body bytes actually written). The CSV (`resource,get_requests,head_requests,bytes_sent`) is written to `metricsPath` when the client receives SIGINT/SIGTERM.
