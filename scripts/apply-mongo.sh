#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
K8S_DIR="${SCRIPT_DIR}/../k8s"

kubectl apply -f "${K8S_DIR}/mongo-namespace.yaml"
kubectl apply -f "${K8S_DIR}/mongo-headless.yaml"
kubectl apply -f "${K8S_DIR}/mongo-statefulset.yaml"
