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
    allowed_cidrs      = ["58.235.174.52/32"] # 인프라 담당 공유기의 외부 IP(12/11). 바뀌면 여기를 고칩니다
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

    # 웹 화면은 공유 ALB의 argocd.carenote-ai.cloud로 엽니다. 허용한 IP에서 온 요청만 규칙에 걸립니다.
    # TLS는 ALB에서 끝내므로 서버는 HTTP로 받습니다(server.insecure). CLI(gRPC)는 port-forward 그대로.
    global     = { domain = local.argocd.host }
    configs    = { params = { "server.insecure" = true } }
    controller = { resources = { requests = { cpu = "250m", memory = "384Mi" }, limits = { memory = "1Gi" } } }
    repoServer = { resources = { requests = { cpu = "100m", memory = "192Mi" }, limits = { memory = "512Mi" } } }
    server = {
      resources = { requests = { cpu = "50m", memory = "128Mi" }, limits = { memory = "256Mi" } }
      ingress = {
        enabled          = true
        ingressClassName = "alb"
        annotations = {
          "alb.ingress.kubernetes.io/group.name"       = "ai-care"
          "alb.ingress.kubernetes.io/scheme"           = "internet-facing"
          "alb.ingress.kubernetes.io/target-type"      = "ip"
          "alb.ingress.kubernetes.io/listen-ports"     = "[{\"HTTP\":80},{\"HTTPS\":443}]"
          "alb.ingress.kubernetes.io/ssl-redirect"     = "443"
          "alb.ingress.kubernetes.io/ssl-policy"       = "ELBSecurityPolicy-TLS13-1-2-2021-06"
          "alb.ingress.kubernetes.io/healthcheck-path" = "/healthz"
          # 허용 IP 밖의 요청은 이 규칙에 안 걸리고 ALB 기본 응답(404)을 받습니다.
          "alb.ingress.kubernetes.io/conditions.argocd-server" = jsonencode([
            { field = "source-ip", sourceIpConfig = { values = local.argocd.allowed_cidrs } }
          ])
        }
      }
    }
    redis = { resources = { requests = { cpu = "50m", memory = "64Mi" }, limits = { memory = "128Mi" } } }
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
  ]
}
