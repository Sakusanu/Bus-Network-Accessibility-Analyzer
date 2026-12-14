# 第三方代码与格式兼容声明

## BusLineDesigner

本项目为兼容既有 `.bll` 单线路文件及其线路节点数据结构，参考并沿用相应的数据格式约定。上游项目：

- 项目：BusLineDesigner
- 仓库：https://github.com/BusLineDesigner/BusLineDesigner
- 上游许可：GNU Affero General Public License v3.0（AGPL-3.0）

BNAA 不包含原版 BusLineDesigner 的主界面、线路编辑页面或其原有组件；本仓库中的分析界面与 BNAA 分析模块按本项目需求独立组织。为尊重上游许可及来源，仓库保留 AGPL-3.0 许可证文本，并注明上述兼容来源。若后续从上游复制、修改或重新引入其代码，应继续遵守相应许可义务并更新本声明。

## 前端依赖

项目目录 `tools/` 和 `assets/` 中包含第三方前端库及样式资源。主要依赖包括 Bootstrap、Vue、jQuery、Pako、JSColor、Popper、XLSX 等。其版权及许可应以各依赖发行包内的声明或官方仓库为准；本项目不主张拥有这些第三方库的版权。

## 地图服务

地图显示及行政区划查询使用高德地图 Web JSAPI。高德地图服务并非本项目的一部分，使用者需自行申请和配置 Key，并遵守高德开放平台的服务协议及配额要求。
