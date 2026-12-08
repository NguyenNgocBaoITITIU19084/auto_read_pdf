"""Which Excel columns each tab can import, and how their cells are read.

A column is matched by its key (what the app's own export writes when a template keeps the key), by its Vietnamese
or English table label (the export's default headers), by a few common aliases, or by the header any saved export
template of that tab gives it. Keys are the export's column keys, so an exported file imports back unchanged."""
from dataclasses import dataclass, field as dc_field


@dataclass(frozen=True)
class Col:
    key: str                     # export column key
    labels: tuple[str, ...]      # VI / EN table labels and aliases
    kind: str = "text"           # how a cell is read, see excel_import.normalize_cell
    field: str = ""              # the entity field it fills ('' = same as key)
    required: bool = False       # the file must have this column
    statuses: dict = dc_field(default_factory=dict)  # kind "status": label -> code

    @property
    def target(self) -> str:
        return self.field or self.key


BOOKING_STATUS_LABELS = {
    "new": ("Mới", "New"), "dispatched": ("Đã điều xe lấy rỗng", "Empty pickup dispatched"),
    "stuffed": ("Đã đóng hàng", "Stuffed"), "gated_in": ("Đã hạ bãi", "Gated in"),
    "done": ("Hoàn tất", "Done"), "cancelled": ("Huỷ", "Hủy", "Cancelled"),
}
VEHICLE_STATUS_LABELS = {
    "ready": ("Sẵn sàng", "Ready"), "active": ("Đang chạy", "Running"),
    "not_ready": ("Không sẵn sàng", "Not ready"), "broken": ("Hư hỏng", "Broken down", "Broken"),
    "maintenance": ("Bảo dưỡng", "Maintenance"), "inactive": ("Ngưng hoạt động", "Out of service"),
}
TRAILER_STATUS_LABELS = {**VEHICLE_STATUS_LABELS, "active": ("Đang dùng", "In use", "Đang chạy", "Running")}
DRIVER_STATUS_LABELS = {
    "active": ("Đang làm", "Working"), "not_ready": ("Không sẵn sàng", "Not ready"),
    "leave": ("Nghỉ phép", "On leave"), "left": ("Đã nghỉ việc", "Left the company", "Nghỉ việc"),
}

# Ports the app looks up (frontend/src/utils/ports.ts): a cell may hold the code or the display name
PORT_NAMES = {
    "CTL": ("Cát Lái", "Cat Lai"), "GNL": ("Cát Lái Giang Nam", "Cat Lai Giang Nam"),
    "THP": ("Tân Cảng Hiệp Phước", "Tan Cang Hiep Phuoc"), "CMS": ("CMS ICD Nhơn Trạch", "CMS ICD Nhon Trach"),
    "IST": ("ICD Tân Cảng Sóng Thần", "ICD Tan Cang Song Than"), "TNT": ("ICD Tân Cảng Nhơn Trạch", "ICD Tan Cang Nhon Trach"),
    "ITC": ("Cảng Quốc tế SP-ITC", "SP-ITC", "SP-ITC International Container Terminal"),
}

# Columns the export writes but an import does not take (derived or system-kept): matched so they raise no warning
_STT = ("STT", "No.", "No")

BOOKING = [
    Col("Booking No", ("Số Booking", "Booking No", "Booking", "Số BK")),
    Col("Carrier", ("Hãng tàu", "Shipping Line", "Carrier")),
    Col("Port of Discharging", ("Cảng đích", "Port of Discharging", "POD")),
    Col("Place of Delivery", ("Điểm giao", "Place of Delivery")),
    Col("Block", ("Block",)),
    Col("T/S Port", ("Cảng chuyển tải", "T/S Port")),
    Col("Equipment Type", ("Loại cont", "Equipment Type")),
    Col("Q'ty", ("Số lượng", "Q'ty", "Qty", "SL"), kind="int"),
    Col("Empty Pick Up CY", ("Bãi cấp rỗng", "Empty Pick Up CY")),
    Col("Full return CY", ("Nơi hạ bãi", "Full return CY")),
    Col("Port Cargo Cut-off", ("Thời gian cắt máng", "Port Cargo Cut-off", "Cut-off", "Cắt máng"), kind="date_dmy"),
    Col("Vessel", ("Tên tàu / Số chuyến", "Vessel / Voyage", "Vessel", "Tên tàu")),
    Col("ETD", ("Ngày tàu chạy (ETD)", "ETD", "Ngày tàu chạy"), kind="date_dmy"),
    Col("Ghi chú", ("Ghi chú", "Note")),
    Col("Trạng thái", ("Trạng thái", "Status"), kind="status", statuses=BOOKING_STATUS_LABELS),
    Col("Tên file PDF", ("Tên file PDF / Ảnh", "Filename / Image", "Tên file PDF")),
]
BOOKING_IGNORED = (*_STT, "Thời gian thêm", "Added")

VESSEL = [
    Col("site_id", ("Mã cảng", "Site ID", "Cảng", "Site"), kind="port", required=True),
    Col("agent", ("Đại lý", "Agent", "Hãng tàu")),
    Col("vessel_name", ("Tên tàu", "Vessel Name", "Vessel"), kind="upper", required=True),
    Col("in_out_voyage", ("Số chuyến", "Voyage", "Chuyến"), kind="upper", required=True),
    Col("actual_berth_time", ("Cập bến (ETA)", "ETA / Berth", "ETA"), kind="vessel_time"),
    Col("actual_departure_time", ("Rời bến (ETD)", "ETD / Departure", "ETD"), kind="vessel_time"),
    Col("closing_time", ("Hạn đóng máng", "Cut-off Time", "Cắt máng"), kind="vessel_time"),
    Col("closing_time_icd", ("Đóng tại ICD", "Cut-off ICD"), kind="vessel_time"),
    Col("in_gate", ("Cổng hạ", "Gate")),
    Col("open_ts", ("Mở cổng hạ", "Open Time"), kind="vessel_time"),
    Col("reefer_open_ts", ("Mở cont lạnh", "Reefer Open"), kind="vessel_time"),
    Col("oog_open_ts", ("Mở cont OOG", "OOG Open"), kind="vessel_time"),
    Col("haz_open_ts", ("Mở cont nguy hiểm", "Haz Open"), kind="vessel_time"),
    Col("remarks", ("Ghi chú", "Remarks", "Note")),
]
VESSEL_IGNORED = (*_STT, "queried_at", "Tra cứu lúc", "Queried At")

_W = "weight"
CONTAINER = [
    Col("containerno", ("Số Container", "Container No", "Số cont", "Container"), kind="container", required=True),
    Col("site_id", ("Mã cảng", "Site ID", "Cảng"), kind="port"),
    Col("event_type", ("Loại tác nghiệp", "Event Type"), kind="upper"),
    Col("event_time", ("Thời gian tác nghiệp", "Event Time"), kind="stamp"),
    Col("in_yard", ("Trong bãi", "In Yard")),
    Col("fel", ("Trạng thái (F/E)", "Full/Empty (F/E)", "F/E"), kind="upper"),
    Col("iso", ("Kích cỡ ISO", "ISO Size", "ISO"), kind="upper"),
    Col("gross", ("Trọng lượng hàng (T)", "Cargo Gross (T)"), kind=_W),
    Col("container_gross", ("Tổng TL cont (T)", "Total Gross (T)"), kind=_W),
    Col("tare_wt", ("TL vỏ (T)", "Tare Wt (T)"), kind=_W),
    Col("manifest_wt", ("TL Manifest (T)", "Manifest Wt (T)"), kind=_W),
    Col("gate_wt", ("TL Cân cổng (T)", "Gate Wt (T)"), kind=_W),
    Col("gate_gross_wt", ("TL Tổng cổng (T)", "Gate Gross Wt (T)"), kind=_W),
    Col("certified_weight", ("TL Chứng nhận (T)", "Certified Wt (T)"), kind=_W),
    Col("vgm", ("Xác nhận VGM", "VGM Status", "VGM")),
    Col("category", ("Loại hình", "Category")),
    Col("cust", ("Giám sát HQ", "Customs Supervised")),
    Col("location", ("Vị trí bãi", "Yard Location")),
    Col("stack", ("Dãy xếp bãi", "Stack")),
    Col("temp", ("Nhiệt độ (°C)", "Temperature")),
    Col("haz", ("Hàng nguy hiểm (IMDG)", "Hazardous (IMDG)")),
    Col("load_to_vessel", ("Xuất tàu", "Load To Vessel")),
    Col("vessel_cutoff", ("Cắt máng tàu (SP-ITC)", "Vessel cut-off (SP-ITC)")),
    Col("pod_destination", ("Cảng đích", "POD / Destination")),
    Col("truck_vessel", ("Xe / Tàu", "Truck / Vessel")),
    Col("trans_in", ("Thời gian vào", "Trans In"), kind="stamp"),
    Col("trans_out", ("Thời gian ra", "Trans Out"), kind="stamp"),
    Col("cont_in_ts", ("Thời điểm cont vào", "Cont In TS"), kind="stamp"),
    Col("cont_out_ts", ("Thời điểm cont ra", "Cont Out TS"), kind="stamp"),
    Col("line_oper", ("Hãng tàu", "Operator"), kind="upper"),
    Col("im_exp", ("Hàng Nhập/Xuất", "Import/Export")),
    Col("bill_book", ("Số Vận đơn / Booking", "Bill / Booking No", "Booking")),
    Col("cust_approval_date", ("Ngày HQ duyệt", "Customs Appr Date")),
    Col("custom_clearance_status", ("Trạng thái Thông quan", "Customs Clearance")),
    Col("infras_fee_status", ("Phí CSHT cảng biển", "Port Infras Fee")),
    Col("item_seal_no", ("Số Niêm chì (Seal)", "Seal No", "Seal")),
    Col("note", ("Ghi chú", "Note")),
]
CONTAINER_IGNORED = (*_STT, "customs_status", "Tình trạng thông quan", "Customs status", "gate_open_ts",
                     "Mở cổng hạ (SP-ITC)", "Gate opens (SP-ITC)", "item_key", "Khóa ePort (Item Key)", "Item Key",
                     "queried_at", "Cập nhật lúc", "Queried At")

_DATES = (
    ("ownership", "ownership_expiry", ("Hạn đăng ký", "Ownership until", "Ownership expiry")),
    ("registration", "registration_expiry", ("Hạn đăng kiểm", "Registration until", "Registration expiry")),
    ("insurance", "insurance_expiry", ("Hạn bảo hiểm", "Insurance until", "Insurance expiry")),
)
_VEHICLE_COMMON = [
    Col("plate", ("Xe", "Truck", "Biển số", "Plate", "Biển số xe"), kind="plate", required=True),
    Col("status", ("Trạng thái", "Status"), kind="status", statuses=VEHICLE_STATUS_LABELS),
    Col("type", ("Loại xe", "Truck type", "Type"), field="vehicle_type"),
    *[Col(k, labels, kind="date_iso", field=f) for k, f, labels in _DATES],
    Col("note", ("Ghi chú", "Note")),
]
FLEET_VEHICLE = [
    *_VEHICLE_COMMON,
    Col("trailer", ("Moóc", "Trailer", "Biển số moóc"), kind="plate", field="trailer_plate"),
]
FLEET_TRUCK = [
    *_VEHICLE_COMMON,
    Col("body", ("Loại thùng", "Body"), field="body_type"),
    Col("payload", ("Tải trọng", "Payload")),
    Col("gross_weight", ("Khối lượng toàn bộ (kg)", "Khối lượng toàn bộ", "Gross weight (kg)"), kind="int"),
]
FLEET_VEHICLE_IGNORED = (*_STT, "driver", "Tài xế", "Driver", "docs", "Giấy tờ", "Documents", "created", "Ngày thêm",
                         "Added")

FLEET_DRIVER = [
    Col("name", ("Tài xế", "Driver", "Họ tên", "Họ và tên", "Tên tài xế", "Name"), required=True),
    Col("status", ("Trạng thái", "Status"), kind="status", statuses=DRIVER_STATUS_LABELS),
    Col("phone", ("SĐT", "Phone", "Số điện thoại", "Điện thoại"), kind="phone"),
    Col("id_number", ("CCCD", "ID card", "Số CCCD", "CMND"), kind="id_number"),
    Col("license_no", ("Số bằng lái", "Licence no.", "Số GPLX")),
    Col("license_class", ("Hạng bằng", "Licence class", "Hạng GPLX"), kind="upper"),
    Col("license_expiry", ("Hạn bằng lái", "Licence until", "Hạn GPLX"), kind="date_iso"),
    Col("note", ("Ghi chú", "Note")),
]
FLEET_DRIVER_IGNORED = (*_STT, "truck", "Xe đang lái", "Driving", "license", "Bằng lái", "Licence", "created",
                        "Ngày thêm", "Added")

FLEET_TRAILER = [
    Col("plate", ("Moóc", "Trailer", "Biển số moóc", "Biển số", "Plate"), kind="plate", required=True),
    Col("status", ("Trạng thái", "Status"), kind="status", statuses=TRAILER_STATUS_LABELS),
    Col("type", ("Loại moóc", "Trailer type"), field="trailer_type"),
    Col("chassis", ("Số khung", "Chassis no."), field="chassis_no", kind="upper"),
    Col("payload", ("Tải trọng", "Payload")),
    Col("year", ("Năm SX", "Year", "Năm sản xuất"), kind="int"),
    *[Col(k, labels, kind="date_iso", field=f) for k, f, labels in _DATES],
    Col("note", ("Ghi chú", "Note")),
]
FLEET_TRAILER_IGNORED = (*_STT, "vehicle", "Đầu kéo đang kéo", "Pulled by", "docs", "Giấy tờ", "Documents", "created",
                         "Ngày thêm", "Added")

# tab -> (columns, headers matched but not imported, display name)
SPECS: dict[str, tuple[list[Col], tuple[str, ...], str]] = {
    "booking": (BOOKING, BOOKING_IGNORED, "Booking"),
    "vessel": (VESSEL, VESSEL_IGNORED, "Lịch tàu"),
    "container": (CONTAINER, CONTAINER_IGNORED, "Tra cứu Cont"),
    "fleet_vehicle": (FLEET_VEHICLE, FLEET_VEHICLE_IGNORED, "Đầu kéo"),
    "fleet_truck": (FLEET_TRUCK, FLEET_VEHICLE_IGNORED, "Xe tải"),
    "fleet_driver": (FLEET_DRIVER, FLEET_DRIVER_IGNORED, "Tài xế"),
    "fleet_trailer": (FLEET_TRAILER, FLEET_TRAILER_IGNORED, "Rơ moóc"),
}
IMPORT_TABS = tuple(SPECS)
