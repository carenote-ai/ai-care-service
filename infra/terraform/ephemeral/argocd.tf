# ArgoCD와 루트 앱 (SPEC-gitops "구성", 인프라 3.13).
# Terraform은 ArgoCD와 루트 앱 하나만 설치하고, 나머지는 ArgoCD가 ai-care-deploy를 읽어 설치합니다.
# 저장소 읽기 키는 여기서 넣지 않습니다. 넣으면 키가 state에 남습니다.
# apply 뒤 infra/scripts/argocd-repo-secret.sh로 넣습니다(SPEC-gitops 열린 질문 1).
# 그 전까지 루트 앱은 "저장소 접근 실패"로 재시도하며 기다립니다.

locals {
  argocd = {
    chart_version      = "10.20.4" # ArgoCD v3.6.4 (12/4 최신)
    apps_chart_version = "2.0.10"
    repo_url           = "https://github.com/carenote-ai/ai-care-deploy.git" # GitHub App 인증은 HTTPS 주소만 씁니다
    root_path          = "root/eks"
    revision           = "main"
    host               = "argocd.carenote-ai.cloud"
  }
}

# EKS 출력값으로 접속합니다. 토큰은 aws CLI로 매번 받습니다(stu01 또는 GitHub 역할, access.tf).
provider "helm" {
  kubernetes = {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
    exec = {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name, "--region", var.region]
    }
  }
}

resource "helm_release" "argocd" {
  name             = "argocd"
  namespace        = "argocd"
  create_namespace = true
  repository       = "https://argoproj.github.io/argo-helm"
  chart            = "argo-cd"
  version          = local.argocd.chart_version
  timeout          = 600

  values = [yamlencode({
    # 로그인은 admin 하나만 씁니다. 비밀번호는 ESO가 Secrets Manager 값으로 바꿉니다(SPEC-gitops "비밀값").
    dex           = { enabled = false }
    notifications = { enabled = false }
    # ApplicationSet은 쓰지 않습니다(App of Apps). CRD는 차트가 그대로 설치합니다.
    applicationSet = { replicas = 0 }

    # 웹 화면은 공유 ALB의 argocd.carenote-ai.cloud로 엽니다. Ingress는 다른 Ingress처럼 ai-care-deploy의
    # argocd-ingress 앱이 관리합니다(허용 IP도 거기). 그래야 밤 삭제가 앱을 지울 때 함께 지워집니다.
    # TLS는 ALB에서 끝내므로 서버는 HTTP로 받습니다(server.insecure). CLI(gRPC)는 port-forward 그대로.
    global = { domain = local.argocd.host }
    # Git 확인 주기: 차트 기본 120초 + 무작위 지연 최대 60초 → 60초 고정(12/15, 병합 → 반영 측정 1분 30초~2분 38초).
    # 30초는 노드 CPU 요청량이 이미 꽉 차 있어(KubeCPUOvercommit) 부하 대비 이득이 작아 쓰지 않음. 즉시 반영이 필요하면 webhook.
    configs = {
      params = { "server.insecure" = true }
      cm     = { "timeout.reconciliation" = "60s", "timeout.reconciliation.jitter" = "0s" }
    }
    # CPU requests 는 12/15 최근 3일 사용량 기준(p95: controller 104m, repo-server 33m, server 3m, redis 3m).
    # 노드 1대가 빠져도 남은 노드에 다 들어가게(KubeCPUOvercommit). 메모리는 그대로
    controller = { resources = { requests = { cpu = "150m", memory = "384Mi" }, limits = { memory = "1Gi" } } }
    repoServer = { resources = { requests = { cpu = "50m", memory = "192Mi" }, limits = { memory = "512Mi" } } }
    server = {
      resources = { requests = { cpu = "20m", memory = "128Mi" }, limits = { memory = "256Mi" } }
    }
    redis = { resources = { requests = { cpu = "10m", memory = "64Mi" }, limits = { memory = "128Mi" } } }
  })]

  # 노드가 준비된 뒤 설치해야 Pod가 뜹니다(노드 그룹은 모듈 안에 있음).
  # 접근 항목(access.tf)에도 의존해야 destroy 때 이 release를 먼저 지우고 접근 권한을 나중에 지웁니다.
  # 없으면 둘이 동시에 지워져 GitHub 역할이 권한을 잃은 뒤 helm uninstall이 실패합니다(12/8 infra-down).
  depends_on = [module.eks, aws_eks_access_policy_association.admin]
}

# 루트 앱: ai-care-deploy의 root/eks에 적힌 ArgoCD 앱 목록을 설치합니다(App of Apps).
resource "helm_release" "argocd_apps" {
  name       = "argocd-apps"
  namespace  = "argocd"
  repository = "https://argoproj.github.io/argo-helm"
  chart      = "argocd-apps"
  version    = local.argocd.apps_chart_version

  values = [yamlencode({
    applications = {
      root = {
        namespace = "argocd"
        project   = "default"
        # 루트 앱을 지우면 하위 앱과 그 리소스도 지웁니다. 밤 삭제 순서는 SPEC-gitops "아침·밤 순서".
        finalizers = ["resources-finalizer.argocd.argoproj.io"]
        source = {
          repoURL        = local.argocd.repo_url
          targetRevision = local.argocd.revision
          path           = local.argocd.root_path
        }
        destination = {
          server    = "https://kubernetes.default.svc"
          namespace = "argocd"
        }
        syncPolicy = {
          automated = { prune = true, selfHeal = true }
        }
      }
    }
  })]

  # 루트 앱이 namespaces 앱을 동기화하기 전에 Terraform이 네임스페이스·ConfigMap을 먼저 만들어야 합니다(app_config.tf).
  # 순서가 바뀌면 네임스페이스 생성이 "already exists"로 실패합니다.
  depends_on = [
    helm_release.argocd,
    kubernetes_config_map_v1.aws_endpoints,
    kubernetes_config_map_v1.monitoring_aws_endpoints,
    kubernetes_config_map_v1.ml_aws_endpoints,
  ]
}
