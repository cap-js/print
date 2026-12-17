const cds = require("@sap/cds");

class PrintService extends cds.Service {
  async init() {
    this.on("READ", this.entities.Files, async (req) => {
      const entityFilterIndex = req.query?.SELECT?.where?.findIndex(
        (item) => typeof item === "object" && Array.isArray(item.ref) && item.ref[0] === "entity",
      );
      const entityName = req.query?.SELECT?.where?.[entityFilterIndex + 2]?.val;
      if (!entityName) return req.reject({ status: 400, message: "PRINT_PROVIDE_FILTER" });
      if (req.query?.SELECT?.where && req.query.SELECT.where.length === 3) {
        delete req.query.SELECT.where;
      } else {
        req.query.SELECT.where.splice(entityFilterIndex, 4);
      }
      if (!cds.model.definitions[entityName])
        return req.reject({ status: 404, message: "PRINT_OBJECT_NOT_FOUND", args: [entityName] });

      // Authorization scoping: the requested entity must be print-enabled and
      // belong to the same service that owns the invoked PrintServiceFiles
      // value help. Without this gate a caller could name any entity in the
      // model (e.g. one behind stronger authorization, or a raw persistence
      // entity) and read back its file/label metadata, bypassing the owning
      // service's @requires/@restrict. Scoping to the same service ensures the
      // service's own authorization already gated this endpoint.
      const requestedEntity = cds.model.definitions[entityName];
      const owningService = req.target?.name?.replace(/\.PrintServiceFiles$/, "");
      const sameService = owningService && entityName.startsWith(`${owningService}.`);
      if (!sameService || !requestedEntity["@PDF.Printable"])
        return req.reject({ status: 403, message: "PRINT_ENTITY_NOT_ALLOWED", args: [entityName] });

      const elements = cds.model.definitions[entityName].elements;

      const largeBinaryFields = Object.entries(elements)
        .filter(([, def]) => def.type === "cds.LargeBinary")
        .map(([name]) => ({ entityName, property: name }));

      const keyFields = Object.entries(elements)
        .filter(([, def]) => def.key)
        .map(([name]) => name);
      keyFields.sort();

      const keys = {};

      for (let i = 0; i < keyFields.length; i++) {
        const keyField = keyFields[i];
        if (keyField === "IsActiveEntity") continue; // select with IsActiveEntity is not supported
        const keyFilterIndex = req.query?.SELECT?.where?.findIndex(
          (item) =>
            typeof item === "object" &&
            Array.isArray(item.ref) &&
            item.ref[0] === `entityKey${i + 1}`,
        );
        const keyValue = req.query?.SELECT?.where?.[keyFilterIndex + 2]?.val;

        keys[keyField] = keyValue;

        if (req.query?.SELECT?.where && req.query.SELECT.where.length === 3) {
          req.query.SELECT.where = undefined;
        } else {
          req.query.SELECT.where.splice(keyFilterIndex, 4);
        }
      }

      const fileNames = await SELECT.one
        .from(entityName)
        .where(keys)
        .columns(
          ...largeBinaryFields.map(
            (f) =>
              cds.model.definitions[entityName].elements[f.property]["@Core.ContentDisposition"]?.[
                "="
              ] ??
              cds.model.definitions[entityName].elements[f.property]["@Core.ContentDisposition"] ??
              cds.model.definitions[entityName].elements[f.property][
                "@Core.ContentDisposition.Filename"
              ]?.["="],
          ),
        );

      largeBinaryFields.forEach((field) => {
        const { entityName, property } = field;

        const fileNameProp =
          cds.model.definitions[entityName].elements[property]["@Core.ContentDisposition"]?.["="] ??
          cds.model.definitions[entityName].elements[property]["@Core.ContentDisposition"] ??
          cds.model.definitions[entityName].elements[property][
            "@Core.ContentDisposition.Filename"
          ]?.["="];
        field.fileName = fileNames[fileNameProp];
        field.label = cds.i18n.labels.for(cds.model.definitions[entityName].elements[property]);
        field.label ??= property;
      });

      const filteredFileFields = this.applyOdataRequestOptions(largeBinaryFields, req);
      return filteredFileFields;
    });

    this.on("READ", this.entities.Queues, async (req) => {
      let result = await this.getQueues(req);

      if (req.errors) return;

      return this.applyOdataRequestOptions(result, req);
    });

    this.on("print", async (req) => {
      return await this.print(req);
    });

    super.init();
  }

  applyOdataRequestOptions(result, req) {
    const orderby = req.query?.SELECT?.orderBy;
    const search = req.query?.SELECT?.search;
    const count = req.query?.SELECT?.count;
    const top = req.query?.SELECT?.limit?.rows?.val;
    const skip = req.query?.SELECT?.limit?.offset?.val;
    const filter = req.query?.SELECT?.where;

    if (filter && Array.isArray(filter) && filter.length === 3) {
      const [field, op, valueObj] = filter;
      if (!field.ref || !field.ref[0] || op !== "=" || !valueObj?.val) {
        return req.reject({
          status: 400,
          message: "PRINT_INVALID_FILTER_FORMAT",
        });
      }
      const filterValue = valueObj.val;
      result = result.filter((item) => item[field.ref[0]] === filterValue);
    } else if (search && Array.isArray(search) && search.length > 0 && search[0].val) {
      const searchTerm = search[0].val.toLowerCase();
      result = result.filter((item) =>
        item.ID !== undefined
          ? item.ID.toLowerCase().includes(searchTerm)
          : item.property.toLowerCase().includes(searchTerm),
      );
      result = result.sort((a, b) =>
        a.ID !== undefined ? a.ID.localeCompare(b.ID) : a.property.localeCompare(b.property),
      );
    } else if (filter && Array.isArray(filter) && filter.length > 0 && filter) {
      result = result.filter((item) => this.evalXpr(filter, item));
      return result;
    }

    if (orderby && Array.isArray(orderby) && orderby.length === 1) {
      const { ref, sort } = orderby[0];
      result = result.sort((a, b) => {
        const comparison = a[ref[0]].localeCompare(b[ref[0]]);
        return sort === "desc" ? -comparison : comparison;
      });
    }

    const skipNumber = parseInt(skip || "0", 10);
    const topNumber = parseInt(top || result.length, 10);
    result = result.slice(skipNumber, skipNumber + topNumber);

    if (count) {
      result.$count = result.length;
    }
    return result;
  }

  evalXpr(xpr, item) {
    const [result] = this.evalRec(xpr, 0, item);
    return result;
  }

  evalRec(expr, index = 0, item) {
    if (expr[index] && typeof expr[index] === "object" && Array.isArray(expr[index].xpr)) {
      const [result] = this.evalRec(expr[index].xpr, 0, item);

      const newExpr = [...expr.slice(0, index), result, ...expr.slice(index + 1)];
      return this.evalRec(newExpr, index, item);
    }

    if (typeof expr[index] === "object" && expr[index].ref) {
      const left = item[expr[index].ref[0]];
      const op = expr[index + 1];
      const right = expr[index + 2]?.val;
      let res;
      switch (op) {
        case "=":
          res = left === right;
          break;
        case "!=":
          res = left !== right;
          break;
        case ">":
          res = left > right;
          break;
        case "<":
          res = left < right;
          break;
        case ">=":
          res = left >= right;
          break;
        case "<=":
          res = left <= right;
          break;
        default:
          res = false;
      }

      if (
        index + 3 < expr.length &&
        typeof expr[index + 3] === "string" &&
        (expr[index + 3] === "and" || expr[index + 3] === "or")
      ) {
        const logic = expr[index + 3];
        const [rightRes, finalIdx] = this.evalRec(expr, index + 4, item);
        return [logic === "and" ? res && rightRes : res || rightRes, finalIdx];
      }

      return [res, index + 3];
    }

    if (typeof expr[index] === "boolean") {
      return [expr[index], index + 1];
    }

    return this.evalRec(expr, index + 1, item);
  }
}

module.exports = PrintService;
